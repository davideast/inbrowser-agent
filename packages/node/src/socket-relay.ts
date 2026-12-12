import { SOCKET_LIMIT, VERSION, record } from './protocol';

// Host-owned relays remain reachable when a guest Worker is forcibly terminated.
export class SocketRelay {
  private closed = false;
  private lastSeen = Date.now();
  private waiting = [false, false];
  private ended = [false, false];
  private timer: ReturnType<typeof setInterval>;
  constructor(
    readonly pid: number,
    private client: MessagePort,
    private guest: MessagePort,
    private removed: () => void,
    idleMs: number,
    readonly port = 0,
  ) {
    // Clamp so client ping/pong and background timer clamping have room to run.
    const idle = Math.max(idleMs, 1500);
    const interval = Math.max(500, Math.min(5000, Math.floor(idle / 3)));
    let lastTick = Date.now();
    this.timer = setInterval(() => {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;
      // Background-tab / sleep throttling can delay ticks well past idle; give
      // the peer a fresh window on resume so foreground HMR sockets survive.
      if (gap > interval * 2 + 2000) this.lastSeen = now;
      else if (now - this.lastSeen > idle) this.close();
    }, interval);
    const ports = [client, guest];
    ports.forEach((port, index) => {
      port.onmessage = (event: MessageEvent<unknown>) => {
        if (this.closed) return;
        try {
          const message = event.data;
          if (!record(message) || message.version !== VERSION || typeof message.type !== 'string')
            return this.close();
          if (index === 0 && message.type === 'ping') {
            this.lastSeen = Date.now();
            client.postMessage({ version: VERSION, type: 'pong', idle });
            return;
          }
          const peer = ports[1 - index];
          if (message.type === 'bytes') {
            if (
              this.waiting[index] ||
              this.ended[index] ||
              !(message.bytes instanceof Uint8Array) ||
              message.bytes.byteLength > SOCKET_LIMIT ||
              typeof message.id !== 'number' ||
              !Number.isSafeInteger(message.id) ||
              message.id < 1
            )
              return this.close();
            // Reconstruct + tight-copy: drop forged extra fields and reject
            // oversized backing or SAB pass-through across realms.
            const bytes = new Uint8Array(message.bytes.byteLength);
            bytes.set(message.bytes);
            this.waiting[index] = true;
            peer.postMessage({ version: VERSION, type: 'bytes', id: message.id, bytes }, [
              bytes.buffer,
            ]);
            return;
          }
          if (message.type === 'ack') {
            if (
              !this.waiting[1 - index] ||
              typeof message.id !== 'number' ||
              !Number.isSafeInteger(message.id) ||
              message.id < 1
            )
              return this.close();
            this.waiting[1 - index] = false;
            peer.postMessage({ version: VERSION, type: 'ack', id: message.id });
            return;
          }
          if (message.type === 'end') {
            if (this.ended[index]) return this.close();
            this.ended[index] = true;
            peer.postMessage({ version: VERSION, type: 'end' });
            return;
          }
          if (message.type === 'close' || message.type === 'error') {
            peer.postMessage({ version: VERSION, type: message.type });
            this.close(false);
            return;
          }
          this.close();
        } catch {
          this.close();
        }
      };
      port.onmessageerror = () => this.close();
    });
    try {
      client.postMessage({ version: VERSION, type: 'pong', idle });
    } catch {
      // Ignored.
    }
  }
  close(notify = true) {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const port of [this.client, this.guest]) {
      port.onmessage = null;
      port.onmessageerror = null;
      try {
        if (notify) port.postMessage({ version: VERSION, type: 'error' });
      } catch {
        // Closed below.
      }
      port.close();
    }
    this.removed();
  }
}
