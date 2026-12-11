import { fault } from './protocol';
import { resourceLimits } from './resource-policy';

/** Kernel-owned input discipline shared by inherited terminal descriptors. */
export class TerminalInput {
  private raw = false;
  private line: number[] = [];

  setRaw(mode: unknown): void {
    if (typeof mode !== 'boolean') throw fault('EINVAL', 'Terminal raw mode must be boolean');
    this.raw = mode;
  }

  hasBufferedLine(): number {
    return this.line.length;
  }

  flushLine(): Uint8Array {
    if (this.line.length === 0) return new Uint8Array(0);
    const out = Uint8Array.from(this.line);
    this.line = [];
    return out;
  }

  receive(
    bytes: Uint8Array,
    queuedBytes: number,
    queuedEofs = 0,
    totalLimit = resourceLimits().child.terminalInputBytes,
  ): { bytes: Uint8Array; eofOffsets: number[]; interrupted: boolean } {
    if (this.raw) {
      if (bytes.length + queuedBytes + queuedEofs > totalLimit)
        throw fault('E2BIG', 'Guest stdin buffer exceeds limit');
      return { bytes, eofOffsets: [], interrupted: false };
    }
    const lineLimit = resourceLimits().child.terminalLineBytes;
    // Buffered unterminated canonical bytes also count against the total so a
    // later newline, ^D, close/EOF flush or raw-mode switch cannot overflow or strand them.
    let fastAppend = true;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      if (b === 3 || b === 4 || b === 10 || b === 13 || b === 127) {
        fastAppend = false;
        break;
      }
    }
    if (fastAppend) {
      if (this.line.length + bytes.length > lineLimit)
        throw fault('E2BIG', `Terminal input line exceeds ${lineLimit} byte limit`);
      if (this.line.length + bytes.length + queuedBytes + queuedEofs > totalLimit)
        throw fault('E2BIG', 'Guest stdin buffer exceeds limit');
      for (let i = 0; i < bytes.length; i++) this.line.push(bytes[i]!);
      return { bytes: new Uint8Array(0), eofOffsets: [], interrupted: false };
    }
    const line = this.line.slice();
    const ready: number[] = [];
    const eofOffsets: number[] = [];
    let interrupted = false;
    for (let idx = 0; idx < bytes.length; idx++) {
      const byte = bytes[idx]!;
      if (byte === 3) {
        line.length = 0;
        ready.length = 0;
        eofOffsets.length = 0;
        interrupted = true;
      } else if (byte === 127) {
        // IUTF8-style erase: drop a whole well-formed UTF-8 codepoint instead
        // of leaving a broken leading/continuation fragment.
        if (line.length > 0) {
          let p = line.length - 1;
          while (p > 0 && (line[p]! & 0xc0) === 0x80 && line.length - 1 - p < 3) p--;
          const len = line.length - p;
          const lead = line[p]!;
          const valid =
            (len === 1 && lead < 0x80) ||
            (len === 2 && lead >= 0xc2 && lead <= 0xdf) ||
            (len === 3 && lead >= 0xe0 && lead <= 0xef) ||
            (len === 4 && lead >= 0xf0 && lead <= 0xf4);
          if (valid) line.length = p;
          else line.pop();
        }
      } else if (byte === 4) {
        // ^D at end of a partial line flushes it without newline; at start of
        // line delivers a soft EOF to the next read without closing the tty.
        if (line.length > 0) {
          for (let k = 0; k < line.length; k++) ready.push(line[k]!);
          line.length = 0;
        } else {
          eofOffsets.push(ready.length);
        }
      } else {
        line.push(byte === 13 ? 10 : byte);
        if (line.length > lineLimit)
          throw fault('E2BIG', `Terminal input line exceeds ${lineLimit} byte limit`);
        if (byte === 10 || byte === 13) {
          // Loop instead of spread to avoid stack overflow on large configured line limits.
          for (let k = 0; k < line.length; k++) ready.push(line[k]!);
          line.length = 0;
        }
      }
    }
    const base = interrupted ? 0 : queuedBytes + queuedEofs;
    if (ready.length + eofOffsets.length + line.length + base > totalLimit)
      throw fault('E2BIG', 'Guest stdin buffer exceeds limit');
    this.line = line;
    return { bytes: Uint8Array.from(ready), eofOffsets, interrupted };
  }
}
