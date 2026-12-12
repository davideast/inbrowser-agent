import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOCKET_LIMIT, VERSION } from '../../src/protocol';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const encoder = new TextEncoder();
const decoder = new TextDecoder();

interface SocketInitMessage {
  type: string;
  version: number;
  url: string;
  key: string;
  protocols: string;
  host: string;
  origin: string;
  containerId?: string;
  port?: number;
}

interface PortPacket {
  version: number;
  type: string;
  id?: number;
  bytes?: Uint8Array;
}

class StubNativeWebSocket {
  readonly url: string;
  readonly protocols: unknown;
  constructor(url: string, protocols?: unknown) {
    this.url = url;
    this.protocols = protocols;
  }
}

class TestCloseEvent extends Event {
  readonly code: number;
  readonly reason: string;
  readonly wasClean: boolean;
  constructor(type: string, init?: CloseEventInit) {
    super(type);
    this.code = init?.code ?? 0;
    this.reason = init?.reason ?? '';
    this.wasClean = init?.wasClean ?? false;
  }
}

function encodeServerFrame(
  opcode: number,
  payload: Uint8Array,
  opts: { fin?: boolean; rsv?: number; masked?: boolean } = {},
): Uint8Array {
  const fin = opts.fin ?? true;
  const rsv = opts.rsv ?? 0;
  const masked = opts.masked ?? false;
  const len = payload.length;
  const headerSize = len < 126 ? 2 : len <= 65535 ? 4 : 10;
  const maskSize = masked ? 4 : 0;
  const out = new Uint8Array(headerSize + maskSize + len);
  out[0] = (fin ? 0x80 : 0) | ((rsv & 7) << 4) | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 65535) {
    out[1] = maskBit | 126;
    out[2] = (len >> 8) & 0xff;
    out[3] = len & 0xff;
  } else {
    out[1] = maskBit | 127;
    out[6] = (len >>> 24) & 0xff;
    out[7] = (len >>> 16) & 0xff;
    out[8] = (len >>> 8) & 0xff;
    out[9] = len & 0xff;
  }
  out.set(payload, headerSize + maskSize);
  return out;
}

function decodeClientFrame(raw: Uint8Array): {
  fin: boolean;
  opcode: number;
  masked: boolean;
  payload: Uint8Array;
} {
  const fin = (raw[0] & 0x80) !== 0;
  const opcode = raw[0] & 0x0f;
  const masked = (raw[1] & 0x80) !== 0;
  let len = raw[1] & 0x7f;
  let at = 2;
  if (len === 126) {
    len = (raw[2] << 8) | raw[3];
    at = 4;
  } else if (len === 127) {
    len = ((raw[6] << 24) | (raw[7] << 16) | (raw[8] << 8) | raw[9]) >>> 0;
    at = 10;
  }
  const mask = masked ? raw.subarray(at, at + 4) : new Uint8Array(4);
  if (masked) at += 4;
  const payload = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    payload[i] = masked ? raw[at + i] ^ mask[i & 3] : raw[at + i];
  }
  return { fin, opcode, masked, payload };
}

function buildHandshake(key: string, extraHeaders: string[] = []): Uint8Array {
  const accept = createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');
  return encoder.encode(
    [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: keep-alive, Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...extraHeaders,
      '',
      '',
    ].join('\r\n'),
  );
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
  }
}

async function nextPacket(port: MessagePort): Promise<PortPacket> {
  return new Promise((resolve) => {
    const onMessage = (event: MessageEvent<unknown>) => {
      port.removeEventListener('message', onMessage);
      resolve(event.data as PortPacket);
    };
    port.addEventListener('message', onMessage);
    port.start();
  });
}

function createPacketReader(port: MessagePort) {
  const buffered: PortPacket[] = [];
  const waiters: Array<(packet: PortPacket) => void> = [];
  port.onmessage = (event: MessageEvent<unknown>) => {
    const packet = event.data as PortPacket;
    const waiter = waiters.shift();
    if (waiter) waiter(packet);
    else buffered.push(packet);
  };
  return {
    buffered,
    next(): Promise<PortPacket> {
      const existing = buffered.shift();
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

interface EnvHarness {
  connections: Array<{ message: SocketInitMessage; port: MessagePort }>;
  pagehideListeners: Array<() => void>;
  setController(active: boolean): void;
  restore(): void;
}

function installBrowserEnv(): EnvHarness {
  const g = globalThis as Record<string, unknown>;
  const saved = {
    WebSocket: Object.getOwnPropertyDescriptor(g, 'WebSocket'),
    CloseEvent: Object.getOwnPropertyDescriptor(g, 'CloseEvent'),
    location: Object.getOwnPropertyDescriptor(g, 'location'),
    navigator: Object.getOwnPropertyDescriptor(g, 'navigator'),
    addEventListener: Object.getOwnPropertyDescriptor(g, 'addEventListener'),
  };

  const connections: Array<{ message: SocketInitMessage; port: MessagePort }> = [];
  const pagehideListeners: Array<() => void> = [];
  let hasController = true;
  const controller = {
    postMessage(message: SocketInitMessage, transfer?: Transferable[]) {
      const port = transfer?.[0] as MessagePort;
      connections.push({ message, port });
    },
  };

  Object.defineProperty(g, 'WebSocket', {
    configurable: true,
    writable: true,
    value: StubNativeWebSocket,
  });
  if (typeof g.CloseEvent === 'undefined') {
    Object.defineProperty(g, 'CloseEvent', {
      configurable: true,
      writable: true,
      value: TestCloseEvent,
    });
  }
  Object.defineProperty(g, 'location', {
    configurable: true,
    writable: true,
    value: {
      href: 'https://preview.example.test/__preview__/c1/3000/app',
      host: 'preview.example.test',
      origin: 'https://preview.example.test',
    },
  });
  Object.defineProperty(g, 'navigator', {
    configurable: true,
    writable: true,
    value: {
      serviceWorker: {
        get controller() {
          return hasController ? controller : null;
        },
      },
    },
  });
  Object.defineProperty(g, 'addEventListener', {
    configurable: true,
    writable: true,
    value: (type: string, listener: () => void) => {
      if (type === 'pagehide') pagehideListeners.push(listener);
    },
  });

  return {
    connections,
    pagehideListeners,
    setController(active: boolean) {
      hasController = active;
    },
    restore() {
      for (const { port } of connections) {
        try {
          port.close();
        } catch {
          // Already closed.
        }
      }
      for (const [key, desc] of Object.entries(saved)) {
        if (desc) Object.defineProperty(g, key, desc);
        else delete g[key];
      }
    },
  };
}

let activeEnv: EnvHarness | undefined;

afterEach(() => {
  activeEnv?.restore();
  activeEnv = undefined;
  vi.useRealTimers();
  vi.resetModules();
});

async function setupSocketModule() {
  const env = installBrowserEnv();
  activeEnv = env;
  const mod = await import('../../src/preview-socket-client');
  mod.installPreviewWebSocket((url) => {
    const match = url.pathname.match(/^\/__preview__\/([\w-]+)\/(\d+)(\/.*)$/);
    return match
      ? { fields: { containerId: match[1], port: Number(match[2]) }, path: match[3] }
      : undefined;
  });
  return { env, mod };
}

describe('preview-socket-client (Web API implementation)', () => {
  it('computes RFC 6455 Sec-WebSocket-Accept matching node:crypto SHA-1 across block boundaries', async () => {
    const { webSocketAcceptKey } = await import('../../src/preview-socket-client');
    // RFC 6455 section 1.3 canonical example
    expect(webSocketAcceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');

    for (const key of ['', 'a', 'x'.repeat(19), 'x'.repeat(20), 'x'.repeat(28), 'y'.repeat(100)]) {
      const expected = createHash('sha1')
        .update(key + WS_GUID)
        .digest('base64');
      expect(webSocketAcceptKey(key)).toBe(expected);
    }
  });

  it('delegates unclaimed URLs to native WebSocket and validates fragments/subprotocols', async () => {
    await setupSocketModule();
    const foreign = new WebSocket('wss://other.example.test/ws', 'chat');
    expect(foreign).toBeInstanceOf(StubNativeWebSocket);

    const sameHostUnclaimed = new WebSocket('wss://preview.example.test/not-preview');
    expect(sameHostUnclaimed).toBeInstanceOf(StubNativeWebSocket);

    expect(() => new WebSocket('wss://preview.example.test/__preview__/c1/3000/ws#frag')).toThrow(
      DOMException,
    );
    expect(
      () => new WebSocket('wss://preview.example.test/__preview__/c1/3000/ws', ['dup', 'dup']),
    ).toThrow(DOMException);
    expect(
      () => new WebSocket('wss://preview.example.test/__preview__/c1/3000/ws', ['bad proto']),
    ).toThrow(DOMException);
  });

  it('completes handshake with trailing frame, negotiates subprotocol, and enforces ack backpressure across payload sizes', async () => {
    const { env } = await setupSocketModule();
    const ws = new WebSocket('https://preview.example.test/__preview__/c1/3000/ws?x=1', [
      'json',
      'chat',
    ]);
    expect(ws.readyState).toBe(0);
    expect(() => ws.send('early')).toThrow(DOMException);

    expect(env.connections).toHaveLength(1);
    const { message, port } = env.connections[0];
    expect(message.type).toBe('socket');
    expect(message.version).toBe(VERSION);
    expect(message.containerId).toBe('c1');
    expect(message.port).toBe(3000);
    expect(message.url).toBe('/ws?x=1');
    expect(message.protocols).toBe('json, chat');
    const reader = createPacketReader(port);

    const events: string[] = [];
    const received: unknown[] = [];
    ws.onopen = () => events.push('open');
    ws.onmessage = (e) => {
      events.push('message');
      received.push(e.data);
    };

    // Send HTTP 101 + first text frame inside a single MessagePort packet.
    const helloFrame = encodeServerFrame(1, encoder.encode('welcome'));
    port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 1,
      bytes: concat(buildHandshake(message.key, ['Sec-WebSocket-Protocol: chat']), helloFrame),
    });

    const handshakeAck = await reader.next();
    expect(handshakeAck).toEqual({ version: VERSION, type: 'ack', id: 1 });
    await flushMicrotasks();
    expect(ws.readyState).toBe(1);
    expect(ws.protocol).toBe('chat');
    expect(events).toEqual(['open', 'message']);
    expect(received).toEqual(['welcome']);

    // Queue 3 frames covering <=125, 126..65535, and >65535 byte payloads.
    const small = 'hi';
    const medium = new Uint8Array(300);
    for (let i = 0; i < medium.length; i++) medium[i] = i & 0xff;
    const large = new Uint8Array(70_000);
    for (let i = 0; i < large.length; i++) large[i] = (i * 7) & 0xff;

    ws.send(small);
    ws.send(medium);
    ws.send(large.buffer);
    expect(ws.bufferedAmount).toBeGreaterThan(70_300);

    // Only packet 1 should arrive until ack(1) is sent.
    const p1 = await reader.next();
    expect(p1.type).toBe('bytes');
    expect(p1.id).toBe(1);
    const f1 = decodeClientFrame(p1.bytes as Uint8Array);
    expect(f1.fin).toBe(true);
    expect(f1.opcode).toBe(1);
    expect(f1.masked).toBe(true);
    expect(decoder.decode(f1.payload)).toBe('hi');
    await flushMicrotasks();
    expect(reader.buffered).toHaveLength(0);

    port.postMessage({ version: VERSION, type: 'ack', id: 1 });
    const p2 = await reader.next();
    expect(p2.id).toBe(2);
    const f2 = decodeClientFrame(p2.bytes as Uint8Array);
    expect(f2.opcode).toBe(2);
    expect(f2.masked).toBe(true);
    expect(f2.payload).toEqual(medium);

    port.postMessage({ version: VERSION, type: 'ack', id: 2 });
    const p3 = await reader.next();
    expect(p3.id).toBe(3);
    const f3 = decodeClientFrame(p3.bytes as Uint8Array);
    expect(f3.opcode).toBe(2);
    expect(f3.masked).toBe(true);
    expect(f3.payload).toEqual(large);

    port.postMessage({ version: VERSION, type: 'ack', id: 3 });
    // Send a Blob payload as well.
    ws.send(new Blob([new Uint8Array([9, 8, 7])]));
    const p4 = await reader.next();
    expect(p4.id).toBe(4);
    const f4 = decodeClientFrame(p4.bytes as Uint8Array);
    expect(f4.opcode).toBe(2);
    expect(Array.from(f4.payload)).toEqual([9, 8, 7]);
    port.postMessage({ version: VERSION, type: 'ack', id: 4 });
    await flushMicrotasks();

    // Wait briefly for the port ack delivery before asserting bufferedAmount === 0.
    await new Promise((r) => setTimeout(r, 10));
    expect(ws.bufferedAmount).toBe(0);

    // Client-initiated clean close handshake.
    expect(() => ws.close(1005)).toThrow(DOMException);
    expect(() => ws.close(1000, 'r'.repeat(124))).toThrow(DOMException);
    const closePromise = new Promise<CloseEvent>((resolve) => {
      ws.onclose = (e) => resolve(e);
    });
    ws.close(1000, 'bye');
    expect(ws.readyState).toBe(2);

    const pClose = await reader.next();
    expect(pClose.type).toBe('bytes');
    expect(pClose.id).toBe(5);
    const fClose = decodeClientFrame(pClose.bytes as Uint8Array);
    expect(fClose.opcode).toBe(8);
    expect((fClose.payload[0] << 8) | fClose.payload[1]).toBe(1000);
    expect(decoder.decode(fClose.payload.subarray(2))).toBe('bye');
    port.postMessage({ version: VERSION, type: 'ack', id: 5 });

    // A data frame arriving while CLOSING must be dropped.
    const lateData = encodeServerFrame(1, encoder.encode('drop-me'));
    const serverClosePayload = concat(new Uint8Array([0x03, 0xe8]), encoder.encode('bye'));
    const serverClose = encodeServerFrame(8, serverClosePayload);
    port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 2,
      bytes: concat(lateData, serverClose),
    });
    port.postMessage({ version: VERSION, type: 'end' });

    const closed = await closePromise;
    expect(ws.readyState).toBe(3);
    expect(closed.code).toBe(1000);
    expect(closed.reason).toBe('bye');
    expect(closed.wasClean).toBe(true);
    expect(received).toEqual(['welcome']);
  });

  it('reassembles fragmented messages with interleaved ping/pong and supports arraybuffer + server close', async () => {
    const { env } = await setupSocketModule();
    const ws = new WebSocket('wss://preview.example.test/__preview__/c1/3000/frag');
    ws.binaryType = 'arraybuffer';
    const { message, port } = env.connections[0];
    const reader = createPacketReader(port);

    const received: unknown[] = [];
    ws.onmessage = (e) => received.push(e.data);
    const closed = new Promise<CloseEvent>((resolve) => {
      ws.onclose = (e) => resolve(e);
    });

    port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 1,
      bytes: buildHandshake(message.key),
    });
    expect(await reader.next()).toEqual({ version: VERSION, type: 'ack', id: 1 });

    // Fragmented binary message split across two chunks with an interleaved ping.
    const frag1 = encodeServerFrame(2, new Uint8Array([1, 2, 3]), { fin: false });
    const ping = encodeServerFrame(9, encoder.encode('hb'));
    const frag2 = encodeServerFrame(0, new Uint8Array([4, 5]), { fin: true });
    port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 2,
      bytes: concat(concat(frag1, ping), frag2),
    });

    // Client responds with pong (opcode 10) carrying 'hb' and acks id 2.
    const out1 = await reader.next();
    const out2 = await reader.next();
    const pongPacket = out1.type === 'bytes' ? out1 : out2;
    const ackPacket = out1.type === 'ack' ? out1 : out2;
    expect(ackPacket).toEqual({ version: VERSION, type: 'ack', id: 2 });
    const pong = decodeClientFrame(pongPacket.bytes as Uint8Array);
    expect(pong.opcode).toBe(10);
    expect(decoder.decode(pong.payload)).toBe('hb');
    port.postMessage({ version: VERSION, type: 'ack', id: pongPacket.id });

    await flushMicrotasks();
    expect(received).toHaveLength(1);
    expect(received[0]).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(received[0] as ArrayBuffer))).toEqual([1, 2, 3, 4, 5]);

    // Server-initiated close frame (1001 "going away").
    const closePayload = concat(new Uint8Array([0x03, 0xe9]), encoder.encode('going away'));
    port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 3,
      bytes: encodeServerFrame(8, closePayload),
    });
    const c1 = await reader.next();
    const c2 = await reader.next();
    const echoClose = c1.type === 'bytes' ? c1 : c2;
    const fEcho = decodeClientFrame(echoClose.bytes as Uint8Array);
    expect(fEcho.opcode).toBe(8);
    expect((fEcho.payload[0] << 8) | fEcho.payload[1]).toBe(1001);
    port.postMessage({ version: VERSION, type: 'ack', id: echoClose.id });
    expect(await reader.next()).toEqual({ version: VERSION, type: 'end' });
    port.postMessage({ version: VERSION, type: 'end' });

    const closeEvent = await closed;
    expect(closeEvent.code).toBe(1001);
    expect(closeEvent.reason).toBe('going away');
    expect(closeEvent.wasClean).toBe(true);
  });

  it('fails sockets on missing controller, bad handshake accept, protocol violations, and oversized payloads', async () => {
    const { env } = await setupSocketModule();

    // Missing service worker controller
    env.setController(false);
    const noCtrlEvents: string[] = [];
    const noCtrl = new WebSocket('wss://preview.example.test/__preview__/c1/3000/no-ctrl');
    const noCtrlClosed = new Promise<CloseEvent>((resolve) => {
      noCtrl.onerror = () => noCtrlEvents.push('error');
      noCtrl.onclose = (e) => {
        noCtrlEvents.push('close');
        resolve(e);
      };
    });
    expect((await noCtrlClosed).code).toBe(1006);
    expect(noCtrlEvents).toEqual(['error', 'close']);
    env.setController(true);

    // Invalid Sec-WebSocket-Accept
    const badWs = new WebSocket('wss://preview.example.test/__preview__/c1/3000/bad');
    const badConn = env.connections[0];
    const badClosed = new Promise<CloseEvent>((resolve) => {
      badWs.onclose = (e) => resolve(e);
    });
    badConn.port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 1,
      bytes: encoder.encode(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong==\r\n\r\n',
      ),
    });
    expect((await badClosed).wasClean).toBe(false);
    expect(await nextPacket(badConn.port)).toEqual({ version: VERSION, type: 'close' });

    // Oversized send (> SOCKET_LIMIT - 14)
    const bigWs = new WebSocket('wss://preview.example.test/__preview__/c1/3000/big');
    const bigConn = env.connections[1];
    const bigReader = createPacketReader(bigConn.port);
    bigConn.port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 1,
      bytes: buildHandshake(bigConn.message.key),
    });
    await bigReader.next();
    const bigClosed = new Promise<CloseEvent>((resolve) => {
      bigWs.onclose = (e) => resolve(e);
    });
    bigWs.send(new Uint8Array(SOCKET_LIMIT));
    expect((await bigClosed).wasClean).toBe(false);

    // Out-of-order incoming bytes packet id
    const oooWs = new WebSocket('wss://preview.example.test/__preview__/c1/3000/ooo');
    const oooConn = env.connections[2];
    const oooClosed = new Promise<CloseEvent>((resolve) => {
      oooWs.onclose = (e) => resolve(e);
    });
    oooConn.port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 2,
      bytes: buildHandshake(oooConn.message.key),
    });
    expect((await oooClosed).wasClean).toBe(false);
  });

  it('sends heartbeat pings every 5s, times out without pong after 15s, and disposes on pagehide', async () => {
    vi.useFakeTimers();
    const { env } = await setupSocketModule();

    const ws = new WebSocket('wss://preview.example.test/__preview__/c1/3000/hb');
    const { port } = env.connections[0];
    const reader = createPacketReader(port);
    const events: string[] = [];
    ws.onerror = () => events.push('error');
    ws.onclose = () => events.push('close');

    vi.advanceTimersByTime(5000);
    expect(await reader.next()).toEqual({ version: VERSION, type: 'ping' });

    // Reply with pong to reset deadline.
    port.postMessage({ version: VERSION, type: 'pong' });
    await vi.advanceTimersByTimeAsync(10);

    // Advance past 15s without further pongs -> error + close.
    await vi.advanceTimersByTimeAsync(20_000);
    await flushMicrotasks();
    expect(events).toEqual(['error', 'close']);

    // Verify pagehide disposes active sockets.
    const ws2 = new WebSocket('wss://preview.example.test/__preview__/c1/3000/hide');
    const port2 = env.connections[1].port;
    const reader2 = createPacketReader(port2);
    for (const listener of env.pagehideListeners) listener();
    expect(await reader2.next()).toEqual({ version: VERSION, type: 'close' });
    await flushMicrotasks();
    expect(ws2.readyState).toBe(3);
  });

  it('keeps close clean when transport close races unacked echo and defers bundled readyState/connecting close', async () => {
    const { env } = await setupSocketModule();
    const ws = new WebSocket('wss://preview.example.test/__preview__/c1/3000/race');
    const { message, port } = env.connections[0];
    const events: string[] = [];
    ws.onopen = () => events.push(`open:${ws.readyState}`);
    ws.onmessage = () => events.push(`msg:${ws.readyState}`);
    ws.onerror = () => events.push('error');
    const closed = new Promise<CloseEvent>((resolve) => {
      ws.onclose = (e) => {
        events.push(`close:${e.wasClean}:${e.code}`);
        resolve(e);
      };
    });
    const bundled = concat(
      concat(buildHandshake(message.key), encodeServerFrame(1, encoder.encode('hi'))),
      encodeServerFrame(8, new Uint8Array([0x03, 0xe8])),
    );
    port.postMessage({ version: VERSION, type: 'bytes', id: 1, bytes: bundled });
    port.postMessage({ version: VERSION, type: 'close' });
    await closed;
    expect(events).toEqual(['open:1', 'msg:1', 'close:true:1000']);

    const bad = new WebSocket('wss://preview.example.test/__preview__/c1/3000/bad2');
    const badConn = env.connections[1];
    const badEvents: string[] = [];
    bad.onopen = () => badEvents.push('open');
    bad.onmessage = () => badEvents.push('msg');
    bad.onerror = () => badEvents.push('error');
    const badClosed = new Promise<void>((resolve) => {
      bad.onclose = () => {
        badEvents.push('close');
        resolve();
      };
    });
    badConn.port.postMessage({
      version: VERSION,
      type: 'bytes',
      id: 1,
      bytes: concat(
        concat(buildHandshake(badConn.message.key), encodeServerFrame(1, encoder.encode('ok'))),
        new Uint8Array([0xff, 0x00]),
      ),
    });
    await badClosed;
    expect(badEvents).toEqual(['open', 'msg', 'error', 'close']);

    const early = new WebSocket('wss://preview.example.test/__preview__/c1/3000/early');
    early.close();
    expect(early.readyState).toBe(2);
    await flushMicrotasks();
    expect(early.readyState).toBe(3);
  });
});
