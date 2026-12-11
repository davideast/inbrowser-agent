// Bounded tail retention for a host process handle's convenience captures.
// Pure: no browser, Worker or memfs dependency, so it runs in the unit tier.
//
// The retained bytes are the single source of both `ContainerProcess.stdout`
// (the chunk array, mutated in place) and `stdoutText` (decoded on demand), so
// the two can never disagree and no second copy of the output is kept. Incoming
// bytes are copied into fixed bounded blocks so empty/tiny writes cannot grow
// `chunks` or make truncation quadratic, and subarray drops cannot pin oversized
// backing buffers past `limit` plus one block of slack.

const CONTINUATION_MASK = 0xc0;
const CONTINUATION = 0x80;
// A UTF-8 sequence has at most three continuation bytes.
const MAX_CONTINUATION_RUN = 3;
const BLOCK = 65536;

export class TailCapture {
  /** Retained byte chunks, oldest first. Mutated in place; never reassigned. */
  readonly chunks: Uint8Array[] = [];
  private retained = 0;
  private dropped = 0;
  private cached: { complete: boolean; value: string } | undefined;
  private tailBuf: Uint8Array | null = null;
  private tailStart = 0;
  private tailUsed = 0;
  private readonly blockSize: number;

  constructor(private readonly limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new RangeError('The capture limit must be a positive safe integer');
    this.blockSize = Math.min(BLOCK, limit);
  }

  /** Bytes discarded from the front so far, 0 while the capture is complete. */
  get truncatedBytes(): number {
    return this.dropped;
  }

  /** Records `count` bytes lost upstream before reaching capture/relay. */
  noteDropped(count: number): void {
    if (!Number.isSafeInteger(count) || count <= 0) return;
    this.dropped += count;
    this.cached = undefined;
  }

  push(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.cached = undefined;
    let srcOff = 0;
    if (bytes.byteLength >= this.limit) {
      this.dropped += this.retained + (bytes.byteLength - this.limit);
      this.retained = 0;
      this.chunks.length = 0;
      this.tailBuf = null;
      this.tailStart = 0;
      this.tailUsed = 0;
      srcOff = bytes.byteLength - this.limit;
    }
    while (srcOff < bytes.byteLength) {
      if (!this.tailBuf || this.tailUsed >= this.tailBuf.byteLength) {
        const remaining = bytes.byteLength - srcOff;
        const cap =
          this.chunks.length >= 4
            ? this.blockSize
            : Math.min(this.blockSize, Math.max(4096, remaining));
        this.tailBuf = new Uint8Array(cap);
        this.tailStart = 0;
        this.tailUsed = 0;
        this.chunks.push(this.tailBuf.subarray(0, 0));
      }
      const take = Math.min(this.tailBuf.byteLength - this.tailUsed, bytes.byteLength - srcOff);
      this.tailBuf.set(bytes.subarray(srcOff, srcOff + take), this.tailUsed);
      this.tailUsed += take;
      this.chunks[this.chunks.length - 1] = this.tailBuf.subarray(this.tailStart, this.tailUsed);
      this.retained += take;
      srcOff += take;
    }
    if (this.retained > this.limit) this.dropFront(this.retained - this.limit);
    if (this.dropped > 0) {
      // The cut may fall inside a multibyte character; drop its remaining bytes so
      // the retained text never begins with a fragment. Counted as dropped.
      for (let run = 0; run < MAX_CONTINUATION_RUN; run++) {
        const first = this.chunks[0]?.[0];
        if (first === undefined || (first & CONTINUATION_MASK) !== CONTINUATION) break;
        this.dropFront(1);
      }
    }
  }

  /**
   * The retained bytes as text. While the stream is still open (`complete`
   * false) an incomplete trailing sequence is withheld until its remaining bytes
   * arrive, as a streaming decoder does; once complete it is flushed. A leading
   * byte-order mark is stripped only from untruncated output, where it is the
   * start of the real stream.
   */
  text(complete: boolean): string {
    if (this.cached?.complete === complete) return this.cached.value;
    const joined = new Uint8Array(this.retained);
    let offset = 0;
    for (const chunk of this.chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoder = new TextDecoder('utf-8', { ignoreBOM: this.dropped > 0 });
    const value = decoder.decode(joined, { stream: !complete });
    this.cached = { complete, value };
    return value;
  }

  private dropFront(count: number): void {
    let remaining = count;
    this.dropped += count;
    this.retained -= count;
    while (remaining > 0) {
      const first = this.chunks[0];
      // retained >= count by construction, so a chunk exists while bytes remain.
      if (first === undefined) break;
      if (first.byteLength <= remaining) {
        remaining -= first.byteLength;
        this.chunks.shift();
      } else {
        this.chunks[0] = first.subarray(remaining);
        if (this.chunks.length === 1) this.tailStart += remaining;
        remaining = 0;
      }
    }
    if (this.chunks.length === 0) {
      this.tailBuf = null;
      this.tailStart = 0;
      this.tailUsed = 0;
    }
  }
}
