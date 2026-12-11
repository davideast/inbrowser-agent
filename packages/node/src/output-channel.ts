import { fault } from './protocol';
import { resourceLimits } from './resource-policy';

// Observers are bounded independently of the convenience captures.
// Slow/cancelled observers never block indefinitely or terminate the guest
// process; bounded grace lets prompt async drains keep up with chunked bursts.
export class OutputChannel {
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private open = true;
  private readonly limit: number;
  private readonly waiters: Array<() => void> = [];
  readonly stream: ReadableStream<Uint8Array>;
  constructor(limit = resourceLimits().child.outputObserverBytes) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('The observer limit must be a positive safe integer');
    this.limit = limit;
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          this.controller = controller;
        },
        pull: () => {
          this.flushWaiters();
        },
        cancel: () => {
          this.open = false;
          this.flushWaiters();
        },
      },
      { highWaterMark: limit, size: (bytes) => bytes.byteLength },
    );
  }
  get pressured(): boolean {
    return this.open && (this.controller.desiredSize ?? 0) <= Math.floor(this.limit / 2);
  }
  waitForRoom(graceMs = 8): Promise<void> | undefined {
    if (!this.pressured) return undefined;
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(finish);
        if (idx >= 0) this.waiters.splice(idx, 1);
        finish();
      }, graceMs);
      this.waiters.push(finish);
    });
  }
  private flushWaiters() {
    if (this.pressured || this.waiters.length === 0) return;
    for (const waiter of this.waiters.splice(0)) waiter();
  }
  push(bytes: Uint8Array) {
    if (!this.open || bytes.byteLength === 0) return;
    const step = Math.min(65536, this.limit);
    for (let offset = 0; offset < bytes.byteLength; offset += step) {
      const part = bytes.subarray(offset, Math.min(offset + step, bytes.byteLength));
      if ((this.controller.desiredSize ?? 0) < part.byteLength) {
        this.open = false;
        this.controller.error(
          fault(
            'E2BIG',
            `Output stream observer exceeded ${this.limit} bytes; drain it while the process runs`,
            { limit: this.limit },
          ),
        );
        this.flushWaiters();
        return;
      }
      this.controller.enqueue(new Uint8Array(part));
    }
  }
  close() {
    if (!this.open) return;
    this.open = false;
    this.controller.close();
    this.flushWaiters();
  }
}
