import { decoder, encoder, errorRecord, fault, record, unwrap } from './value-guards';

export {
  asCloneFault,
  decoder,
  encoder,
  errorRecord,
  fault,
  isFileDescriptor,
  isStdioBindings,
  isUnsharedUint8Array,
  record,
  reviveError,
  sliceBytes,
  tightBytes,
  unwrap,
  type ErrorRecord,
  type StdioBindings,
} from './value-guards';

export const VERSION = 5;
export const CAPACITY = 1024 * 1024;
export const HEADER_BYTES = 16;
export const CALL_TIMEOUT = 5000;
export const SYSCALL_FRAMING_SLACK = 64 * 1024;
export const DEFAULT_MAX_SYSCALL_BYTES = 32 * 1024 * 1024 + SYSCALL_FRAMING_SLACK;
export const SEEK_SET = 0;
export const SEEK_CUR = 1;
export const SEEK_END = 2;
export const MAX_DECODE_DEPTH = 256;
export const SOCKET_LIMIT = 1024 * 1024;

const FRAME_MAGIC_0 = 0x53; // 'S'
const FRAME_MAGIC_1 = 0x42; // 'B'
const FRAME_MAGIC_2 = 0x76; // 'v'
const FRAME_VERSION = 0x05;

const TAG_UNDEFINED = 0x00;
const TAG_NULL = 0x01;
const TAG_FALSE = 0x02;
const TAG_TRUE = 0x03;
const TAG_INT32 = 0x04;
const TAG_FLOAT64 = 0x05;
const TAG_STRING = 0x06;
const TAG_UTF16_STRING = 0x07;
const TAG_UINT8ARRAY = 0x08;
const TAG_DATE = 0x09;
const TAG_BIGINT = 0x0a;
const TAG_HOLE = 0x0b;
const TAG_ARRAY = 0x0c;
const TAG_OBJECT = 0x0d;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

class FrameWriter {
  private buf = new Uint8Array(256);
  private view = new DataView(this.buf.buffer);
  private pos = 0;
  private active: Set<object> | null = null;

  constructor() {
    this.buf[0] = FRAME_MAGIC_0;
    this.buf[1] = FRAME_MAGIC_1;
    this.buf[2] = FRAME_MAGIC_2;
    this.buf[3] = FRAME_VERSION;
    this.pos = 4;
  }

  private getActive(): Set<object> {
    if (this.active === null) this.active = new Set();
    return this.active;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    if (nextCap < needed) nextCap = needed + 64;
    const grown = new Uint8Array(nextCap);
    grown.set(this.buf.subarray(0, this.pos), 0);
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  private writeU8(byte: number): void {
    this.ensure(1);
    this.buf[this.pos++] = byte;
  }

  private writeU32(value: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, value, true);
    this.pos += 4;
  }

  private writeI32(value: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, value, true);
    this.pos += 4;
  }

  private writeF64(value: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, value, true);
    this.pos += 8;
  }

  private writeBytes(bytes: Uint8Array): void {
    const len = bytes.byteLength;
    this.writeU32(len);
    this.ensure(len);
    this.buf.set(new Uint8Array(bytes.buffer, bytes.byteOffset, len), this.pos);
    this.pos += len;
  }

  writeStringValue(text: string): void {
    const len = text.length;
    if (len <= 256) {
      let ascii = true;
      for (let i = 0; i < len; i++) {
        if (text.charCodeAt(i) >= 0x80) {
          ascii = false;
          break;
        }
      }
      if (ascii) {
        this.ensure(5 + len);
        const buf = this.buf;
        let p = this.pos;
        buf[p++] = TAG_STRING;
        buf[p++] = len & 0xff;
        buf[p++] = (len >>> 8) & 0xff;
        buf[p++] = (len >>> 16) & 0xff;
        buf[p++] = (len >>> 24) & 0xff;
        for (let i = 0; i < len; i++) buf[p++] = text.charCodeAt(i);
        this.pos = p;
        return;
      }
    }
    if (hasLoneSurrogate(text)) {
      this.writeU8(TAG_UTF16_STRING);
      this.writeU32(len);
      this.ensure(len * 2);
      for (let i = 0; i < len; i++) {
        this.view.setUint16(this.pos, text.charCodeAt(i), true);
        this.pos += 2;
      }
      return;
    }
    this.writeU8(TAG_STRING);
    this.writeBytes(encoder.encode(text));
  }

  writeValue(value: unknown): void {
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
      this.writeU8(TAG_UNDEFINED);
      return;
    }
    if (value === null) {
      this.writeU8(TAG_NULL);
      return;
    }
    if (typeof value === 'boolean') {
      this.writeU8(value ? TAG_TRUE : TAG_FALSE);
      return;
    }
    if (typeof value === 'number') {
      if (
        Number.isInteger(value) &&
        !Object.is(value, -0) &&
        value >= -2147483648 &&
        value <= 2147483647
      ) {
        this.writeU8(TAG_INT32);
        this.writeI32(value);
      } else {
        this.writeU8(TAG_FLOAT64);
        this.writeF64(value);
      }
      return;
    }
    if (typeof value === 'string') {
      this.writeStringValue(value);
      return;
    }
    if (typeof value === 'bigint') {
      this.writeU8(TAG_BIGINT);
      this.writeBytes(encoder.encode(value.toString()));
      return;
    }
    if (value instanceof Uint8Array) {
      this.writeU8(TAG_UINT8ARRAY);
      this.writeBytes(value);
      return;
    }
    if (Object.prototype.toString.call(value) === '[object Date]') {
      this.writeU8(TAG_DATE);
      this.writeF64(Date.prototype.getTime.call(value));
      return;
    }
    if (Array.isArray(value)) {
      const active = this.getActive();
      if (active.has(value)) throw new TypeError('Converting circular structure to binary');
      active.add(value);
      try {
        this.writeU8(TAG_ARRAY);
        this.writeU32(value.length);
        for (let i = 0; i < value.length; i++) {
          if (!(i in value)) this.writeU8(TAG_HOLE);
          else this.writeValue(value[i]);
        }
      } finally {
        active.delete(value);
      }
      return;
    }
    if (record(value)) {
      const active = this.getActive();
      if (active.has(value)) throw new TypeError('Converting circular structure to binary');
      active.add(value);
      try {
        const keys = Object.keys(value);
        this.writeU8(TAG_OBJECT);
        const countPos = this.pos;
        this.writeU32(0);
        let written = 0;
        for (let i = 0; i < keys.length; i++) {
          const key = keys[i]!;
          const item = value[key];
          if (item !== undefined && typeof item !== 'function' && typeof item !== 'symbol') {
            this.writeStringValue(key);
            this.writeValue(item);
            written++;
          }
        }
        this.view.setUint32(countPos, written, true);
      } finally {
        active.delete(value);
      }
      return;
    }
    this.writeU8(TAG_UNDEFINED);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

export function encode(value: unknown): Uint8Array {
  const writer = new FrameWriter();
  writer.writeValue(value);
  return writer.finish();
}

export function decode(bytes: Uint8Array): unknown {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 5)
    throw fault('EPROTO', 'Malformed binary v5 frame');
  if (
    bytes[0] !== FRAME_MAGIC_0 ||
    bytes[1] !== FRAME_MAGIC_1 ||
    bytes[2] !== FRAME_MAGIC_2 ||
    bytes[3] !== FRAME_VERSION
  )
    throw fault('EPROTO', 'Unsupported wire frame version');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 4;

  const requireBytes = (count: number): void => {
    if (count < 0 || pos + count > bytes.byteLength)
      throw fault('EPROTO', 'Truncated binary v5 frame');
  };
  const readU8 = (): number => {
    requireBytes(1);
    return bytes[pos++]!;
  };
  const readU32 = (): number => {
    requireBytes(4);
    const val = view.getUint32(pos, true);
    pos += 4;
    return val;
  };
  const readI32 = (): number => {
    requireBytes(4);
    const val = view.getInt32(pos, true);
    pos += 4;
    return val;
  };
  const readF64 = (): number => {
    requireBytes(8);
    const val = view.getFloat64(pos, true);
    pos += 8;
    return val;
  };
  const readStringByTag = (tag: number): string => {
    if (tag === TAG_STRING) {
      const len = readU32();
      requireBytes(len);
      if (len <= 64) {
        let ascii = true;
        for (let i = 0; i < len; i++) {
          if (bytes[pos + i]! >= 0x80) {
            ascii = false;
            break;
          }
        }
        if (ascii) {
          let out = '';
          const end = pos + len;
          while (pos < end) out += String.fromCharCode(bytes[pos++]!);
          return out;
        }
      }
      const text = decoder.decode(bytes.subarray(pos, pos + len));
      pos += len;
      return text;
    }
    if (tag === TAG_UTF16_STRING) {
      const units = readU32();
      if (units > 0x3fffffff) throw fault('EPROTO', 'Invalid UTF-16 string length');
      requireBytes(units * 2);
      const chunks: string[] = [];
      for (let offset = 0; offset < units; offset += 4096) {
        const end = Math.min(units, offset + 4096);
        const codes: number[] = [];
        for (let i = offset; i < end; i++) {
          codes.push(view.getUint16(pos, true));
          pos += 2;
        }
        chunks.push(String.fromCharCode(...codes));
      }
      return chunks.join('');
    }
    throw fault('EPROTO', 'Expected string tag in binary v5 frame');
  };

  const readValue = (depth = 0): unknown => {
    const tag = readU8();
    switch (tag) {
      case TAG_UNDEFINED:
        return undefined;
      case TAG_NULL:
        return null;
      case TAG_FALSE:
        return false;
      case TAG_TRUE:
        return true;
      case TAG_INT32:
        return readI32();
      case TAG_FLOAT64:
        return readF64();
      case TAG_STRING:
      case TAG_UTF16_STRING:
        return readStringByTag(tag);
      case TAG_UINT8ARRAY: {
        const len = readU32();
        requireBytes(len);
        const slice = bytes.slice(pos, pos + len);
        pos += len;
        return slice;
      }
      case TAG_DATE:
        return new Date(readF64());
      case TAG_BIGINT: {
        const len = readU32();
        requireBytes(len);
        const digits = decoder.decode(bytes.subarray(pos, pos + len));
        pos += len;
        try {
          return BigInt(digits);
        } catch {
          throw fault('EPROTO', 'Invalid bigint in binary v5 frame');
        }
      }
      case TAG_ARRAY: {
        if (depth >= MAX_DECODE_DEPTH)
          throw fault('EPROTO', 'Binary v5 frame exceeds maximum nesting depth');
        const len = readU32();
        if (len > bytes.byteLength - pos) throw fault('EPROTO', 'Invalid array length');
        const list = new Array<unknown>(len);
        for (let i = 0; i < len; i++) {
          requireBytes(1);
          if (bytes[pos] === TAG_HOLE) {
            pos++;
          } else {
            list[i] = readValue(depth + 1);
          }
        }
        return list;
      }
      case TAG_OBJECT: {
        if (depth >= MAX_DECODE_DEPTH)
          throw fault('EPROTO', 'Binary v5 frame exceeds maximum nesting depth');
        const count = readU32();
        if (count > bytes.byteLength - pos) throw fault('EPROTO', 'Invalid object entry count');
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < count; i++) {
          const key = readStringByTag(readU8());
          const item = readValue(depth + 1);
          if (key === '__proto__' || key in Object.prototype) {
            Object.defineProperty(obj, key, {
              value: item,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          } else {
            obj[key] = item;
          }
        }
        return obj;
      }
      default:
        throw fault('EPROTO', 'Unknown binary v5 tag');
    }
  };

  const result = readValue();
  if (pos !== bytes.byteLength) throw fault('EPROTO', 'Trailing bytes in binary v5 frame');
  return result;
}

const STATUS_WAITING = 0;
const STATUS_COMPLETE = 1;
const STATUS_MORE = 2;
const STATUS_REQUEST = 3;
const STATUS_READY = 5;
const SAB_SPIN_LIMIT = 8192;
const SAB_SYNC_SLICE_MS = 8;

type WaitAsyncFn = (
  typedArray: Int32Array,
  index: number,
  value: number,
  timeout?: number,
) => { async: false; value: 'not-equal' | 'timed-out' } | { async: true; value: Promise<string> };

function getWaitAsync(): WaitAsyncFn | undefined {
  const fn = (Atomics as { waitAsync?: unknown }).waitAsync;
  return typeof fn === 'function' ? (fn as WaitAsyncFn) : undefined;
}

export class Syscalls {
  private readonly control: Int32Array;
  private readonly payload: Uint8Array;
  private sequence = 0;
  private poisoned = false;
  private sabChecked = false;
  private sabRequestsEnabled = false;
  constructor(
    private port: MessagePort,
    shared: SharedArrayBuffer,
    // resource-policy.ts imports this module, so runtime deadlines and payload
    // bounds arrive as parameters rather than through the realm accessor.
    private readonly callTimeoutMs: number = CALL_TIMEOUT,
    private readonly maxPayloadBytes: number = DEFAULT_MAX_SYSCALL_BYTES,
  ) {
    this.control = new Int32Array(shared, 0, 4);
    this.payload = new Uint8Array(shared, HEADER_BYTES);
  }

  private waitForTurn(deadline: number, expected = STATUS_WAITING, spin = false): number {
    if (spin) {
      for (let i = 0; i < SAB_SPIN_LIMIT; i++) {
        const status = Atomics.load(this.control, 0);
        if (status !== expected) return status;
      }
    }
    for (;;) {
      const status = Atomics.load(this.control, 0);
      if (status !== expected) return status;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        this.poisoned = true;
        throw fault('ETIMEDOUT', 'Kernel did not complete syscall');
      }
      Atomics.wait(this.control, 0, expected, remaining);
    }
  }

  private failProtocol(): never {
    this.poisoned = true;
    throw fault('EPROTO', 'Invalid syscall completion');
  }

  private decodeReply(bytes: Uint8Array): unknown {
    let decoded: unknown;
    try {
      decoded = decode(bytes);
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
    if (
      !record(decoded) ||
      typeof decoded.ok !== 'boolean' ||
      (decoded.ok === false && !record(decoded.error))
    ) {
      this.poisoned = true;
    }
    return unwrap(decoded);
  }

  call(op: string, args: unknown[] = []): unknown {
    // A poisoned channel is the one EPIPE that is a channel failure, not a
    // closed container or process, so it names its kind explicitly.
    if (this.poisoned) throw fault('EPIPE', 'Syscall channel failed', { kind: 'channel' });
    const sequence = ++this.sequence;
    const request = encode({ version: VERSION, sequence, op, args });
    if (request.length > this.maxPayloadBytes)
      throw fault('E2BIG', 'Syscall request exceeds policy limit', {
        limit: this.maxPayloadBytes,
        actual: request.length,
      });

    if (!this.sabChecked) {
      this.sabChecked = true;
      this.sabRequestsEnabled = Atomics.load(this.control, 0) === STATUS_READY;
    }

    const deadline = Date.now() + this.callTimeoutMs;
    const useSabRequest = this.sabRequestsEnabled && request.length <= CAPACITY;
    let firstStatus: number;
    if (useSabRequest) {
      this.payload.set(request, 0);
      Atomics.store(this.control, 1, request.length);
      Atomics.store(this.control, 2, sequence);
      Atomics.store(this.control, 3, request.length);
      Atomics.store(this.control, 0, STATUS_REQUEST);
      Atomics.notify(this.control, 0);
      firstStatus = this.waitForTurn(deadline, STATUS_REQUEST, true);
    } else {
      Atomics.store(this.control, 0, STATUS_WAITING);
      let posted = false;
      try {
        if (request.length <= CAPACITY) {
          this.port.postMessage(request);
          posted = true;
        } else {
          for (let offset = 0; offset < request.length; offset += CAPACITY) {
            const end = Math.min(request.length, offset + CAPACITY);
            this.port.postMessage({
              v5Chunk: 'req',
              sequence,
              totalBytes: request.length,
              offset,
              data: request.slice(offset, end),
            });
            posted = true;
          }
        }
      } catch (error) {
        if (posted) {
          this.poisoned = true;
        } else {
          this.sequence--;
        }
        if (
          error instanceof RangeError &&
          error.message.includes('Maximum call stack size exceeded')
        )
          throw new RangeError('Maximum call stack size exceeded');
        throw error;
      }
      firstStatus = this.waitForTurn(deadline);
    }
    const firstSize = Atomics.load(this.control, 1);
    const firstSeq = Atomics.load(this.control, 2);
    const rawTotal = Atomics.load(this.control, 3);
    const totalBytes = rawTotal === 0 ? firstSize : rawTotal;

    if (firstSeq !== sequence || firstSize < 0 || firstSize > CAPACITY) this.failProtocol();

    if (firstStatus === STATUS_COMPLETE) {
      if (totalBytes !== firstSize) this.failProtocol();
      return this.decodeReply(this.payload.slice(0, firstSize));
    }

    if (
      firstStatus !== STATUS_MORE ||
      firstSize === 0 ||
      totalBytes <= firstSize ||
      totalBytes > this.maxPayloadBytes
    )
      this.failProtocol();

    let assembled: Uint8Array;
    try {
      assembled = new Uint8Array(totalBytes);
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
    assembled.set(this.payload.subarray(0, firstSize), 0);
    let received = firstSize;

    while (received < totalBytes) {
      Atomics.store(this.control, 0, STATUS_WAITING);
      this.port.postMessage({ v5Chunk: 'pull', sequence, offset: received });
      const nextStatus = this.waitForTurn(deadline);
      const nextSize = Atomics.load(this.control, 1);
      const nextSeq = Atomics.load(this.control, 2);
      const nextTotal = Atomics.load(this.control, 3);
      if (
        nextSeq !== sequence ||
        nextTotal !== totalBytes ||
        nextSize <= 0 ||
        nextSize > CAPACITY ||
        received + nextSize > totalBytes
      )
        this.failProtocol();
      const complete = received + nextSize === totalBytes;
      if (complete ? nextStatus !== STATUS_COMPLETE : nextStatus !== STATUS_MORE)
        this.failProtocol();
      assembled.set(this.payload.subarray(0, nextSize), received);
      received += nextSize;
    }

    return this.decodeReply(assembled);
  }
}

export interface SyscallResponder {
  handleMessage(data: unknown): void;
  dispose(): void;
}

export interface SyscallResponderOptions {
  sabRequests?: boolean;
}

export function createSyscallResponder(
  shared: SharedArrayBuffer,
  handler: (op: string, args: unknown[]) => unknown,
  getMaxPayloadBytes: () => number = () => DEFAULT_MAX_SYSCALL_BYTES,
  options?: SyscallResponderOptions,
): SyscallResponder {
  const control = new Int32Array(shared, 0, 4);
  const payload = new Uint8Array(shared, HEADER_BYTES);
  const waitAsync = options?.sabRequests === true ? getWaitAsync() : undefined;
  let disposed = false;
  let waitArmed = false;
  let yieldTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRequest: {
    sequence: number;
    totalBytes: number;
    offset: number;
    buffer: Uint8Array;
  } | null = null;
  let rejectedRequest: { sequence: number; limit: number; actual: number; oom?: boolean } | null =
    null;
  let pendingReply: { sequence: number; bytes: Uint8Array; offset: number } | null = null;

  const publishChunk = (
    sequence: number,
    chunk: Uint8Array,
    totalBytes: number,
    status: number,
  ): void => {
    payload.set(chunk, 0);
    Atomics.store(control, 1, chunk.byteLength);
    Atomics.store(control, 2, sequence);
    Atomics.store(control, 3, totalBytes);
    Atomics.store(control, 0, status);
    Atomics.notify(control, 0);
  };

  const sendReplyBytes = (sequence: number, rawBytes: Uint8Array, maxBytes: number): void => {
    let bytes = rawBytes;
    if (bytes.byteLength > maxBytes) {
      bytes = encode({
        ok: false,
        error: errorRecord(
          fault('E2BIG', 'Syscall response exceeds policy limit', {
            limit: maxBytes,
            actual: bytes.byteLength,
          }),
        ),
      });
    }
    if (bytes.byteLength <= CAPACITY) {
      pendingReply = null;
      publishChunk(sequence, bytes, bytes.byteLength, STATUS_COMPLETE);
      return;
    }
    const first = bytes.subarray(0, CAPACITY);
    pendingReply = { sequence, bytes, offset: CAPACITY };
    publishChunk(sequence, first, bytes.byteLength, STATUS_MORE);
  };

  const executeFrame = (frameBytes: Uint8Array, maxBytes: number, fallbackSequence = -1): void => {
    let sequence = fallbackSequence;
    let encodedReply: Uint8Array;
    try {
      const request = decode(frameBytes);
      if (
        !record(request) ||
        request.version !== VERSION ||
        typeof request.sequence !== 'number' ||
        !Number.isInteger(request.sequence) ||
        typeof request.op !== 'string' ||
        !Array.isArray(request.args)
      )
        throw fault('EPROTO', 'Invalid syscall');
      sequence = request.sequence;
      encodedReply = encode({ ok: true, value: handler(request.op, request.args) });
    } catch (error) {
      try {
        encodedReply = encode({ ok: false, error: errorRecord(error) });
      } catch {
        encodedReply = encode({
          ok: false,
          error: errorRecord(
            fault('ENOMEM', 'Syscall failed and response encoding ran out of memory'),
          ),
        });
      }
    }
    sendReplyBytes(sequence, encodedReply, maxBytes);
  };

  const processSabRequest = (): void => {
    const maxBytes = Math.min(getMaxPayloadBytes(), 0x7fffffff);
    const size = Atomics.load(control, 1);
    const seq = Atomics.load(control, 2);
    const total = Atomics.load(control, 3);
    pendingRequest = null;
    rejectedRequest = null;
    pendingReply = null;
    if (size < 0 || size > CAPACITY || total !== size) {
      sendReplyBytes(
        Number.isInteger(seq) ? seq : -1,
        encode({ ok: false, error: errorRecord(fault('EPROTO', 'Invalid syscall request')) }),
        maxBytes,
      );
      return;
    }
    executeFrame(payload.slice(0, size), maxBytes, Number.isInteger(seq) ? seq : -1);
  };

  const scheduleArmWait = (): void => {
    if (!waitAsync || disposed || waitArmed || yieldTimer !== undefined) return;
    yieldTimer = setTimeout(() => {
      yieldTimer = undefined;
      armWait();
    }, 0);
  };

  const armWait = (): void => {
    if (!waitAsync || disposed || waitArmed || yieldTimer !== undefined) return;
    const sliceStart = Date.now();
    let syncFlips = 0;
    for (;;) {
      if (disposed) return;
      const status = Atomics.load(control, 0);
      if (status === STATUS_REQUEST) {
        if (++syncFlips > 16 && Date.now() - sliceStart >= SAB_SYNC_SLICE_MS) {
          scheduleArmWait();
          return;
        }
        try {
          processSabRequest();
        } catch {
          // Mirror port.onmessage: never crash the shared kernel Worker.
        }
        continue;
      }
      const result = waitAsync(control, 0, status);
      if (!result.async) {
        if (++syncFlips > 16 && Date.now() - sliceStart >= SAB_SYNC_SLICE_MS) {
          scheduleArmWait();
          return;
        }
        continue;
      }
      waitArmed = true;
      result.value.then(
        () => {
          waitArmed = false;
          armWait();
        },
        () => {
          waitArmed = false;
        },
      );
      return;
    }
  };

  if (waitAsync) {
    Atomics.store(control, 0, STATUS_READY);
    armWait();
  }

  return {
    handleMessage(data: unknown): void {
      const maxBytes = Math.min(getMaxPayloadBytes(), 0x7fffffff);

      if (data instanceof Uint8Array) {
        pendingRequest = null;
        rejectedRequest = null;
        pendingReply = null;
        if (data.byteLength > CAPACITY) {
          sendReplyBytes(
            -1,
            encode({
              ok: false,
              error: errorRecord(
                fault('E2BIG', 'Invalid syscall request chunk', {
                  limit: CAPACITY,
                  actual: data.byteLength,
                }),
              ),
            }),
            maxBytes,
          );
          return;
        }
        executeFrame(data, maxBytes);
        return;
      }

      if (record(data) && data.v5Chunk === 'req') {
        pendingReply = null;
        const { sequence, totalBytes, offset, data: chunk } = data;
        if (
          typeof sequence !== 'number' ||
          !Number.isInteger(sequence) ||
          sequence < -0x80000000 ||
          sequence > 0x7fffffff ||
          typeof totalBytes !== 'number' ||
          !Number.isSafeInteger(totalBytes) ||
          totalBytes <= CAPACITY ||
          typeof offset !== 'number' ||
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          !(chunk instanceof Uint8Array) ||
          chunk.byteLength === 0 ||
          chunk.byteLength > CAPACITY ||
          offset + chunk.byteLength > totalBytes ||
          (offset + chunk.byteLength !== totalBytes && chunk.byteLength !== CAPACITY)
        ) {
          pendingRequest = null;
          rejectedRequest = null;
          const seq =
            typeof sequence === 'number' &&
            Number.isInteger(sequence) &&
            sequence >= -0x80000000 &&
            sequence <= 0x7fffffff
              ? sequence
              : -1;
          sendReplyBytes(
            seq,
            encode({ ok: false, error: errorRecord(fault('EPROTO', 'Invalid request chunk')) }),
            maxBytes,
          );
          return;
        }

        const isFinal = offset + chunk.byteLength === totalBytes;
        if (offset === 0 && totalBytes > maxBytes) {
          pendingRequest = null;
          rejectedRequest = { sequence, limit: maxBytes, actual: totalBytes };
        }
        if (rejectedRequest && rejectedRequest.sequence === sequence) {
          if (isFinal) {
            const { limit, actual, oom } = rejectedRequest;
            rejectedRequest = null;
            sendReplyBytes(
              sequence,
              encode({
                ok: false,
                error: errorRecord(
                  oom
                    ? fault('ENOMEM', 'Syscall request assembly failed')
                    : fault('E2BIG', 'Syscall request exceeds policy limit', { limit, actual }),
                ),
              }),
              maxBytes,
            );
          }
          return;
        }
        rejectedRequest = null;

        if (offset === 0) {
          let buffer: Uint8Array;
          try {
            buffer = new Uint8Array(totalBytes);
          } catch {
            pendingRequest = null;
            rejectedRequest = { sequence, limit: maxBytes, actual: totalBytes, oom: true };
            return;
          }
          buffer.set(chunk, 0);
          pendingRequest = { sequence, totalBytes, offset: chunk.byteLength, buffer };
        } else if (
          pendingRequest &&
          pendingRequest.sequence === sequence &&
          pendingRequest.totalBytes === totalBytes &&
          pendingRequest.offset === offset
        ) {
          pendingRequest.buffer.set(chunk, offset);
          pendingRequest.offset += chunk.byteLength;
        } else {
          pendingRequest = null;
          sendReplyBytes(
            sequence,
            encode({
              ok: false,
              error: errorRecord(fault('EPROTO', 'Out-of-order request chunk')),
            }),
            maxBytes,
          );
          return;
        }

        if (isFinal && pendingRequest) {
          const assembled = pendingRequest.buffer;
          pendingRequest = null;
          executeFrame(assembled, maxBytes, sequence);
        }
        return;
      }

      if (record(data) && data.v5Chunk === 'pull') {
        const { sequence, offset } = data;
        if (
          typeof sequence !== 'number' ||
          !Number.isInteger(sequence) ||
          typeof offset !== 'number' ||
          !Number.isSafeInteger(offset) ||
          !pendingReply ||
          pendingReply.sequence !== sequence ||
          pendingReply.offset !== offset
        ) {
          pendingReply = null;
          const seq = typeof sequence === 'number' && Number.isInteger(sequence) ? sequence : -1;
          publishChunk(
            seq,
            encode({ ok: false, error: errorRecord(fault('EPROTO', 'Invalid reply pull')) }),
            0,
            STATUS_COMPLETE,
          );
          return;
        }
        const total = pendingReply.bytes.byteLength;
        const nextLen = Math.min(CAPACITY, total - offset);
        const slice = pendingReply.bytes.subarray(offset, offset + nextLen);
        pendingReply.offset += nextLen;
        const done = pendingReply.offset >= total;
        if (done) pendingReply = null;
        publishChunk(sequence, slice, total, done ? STATUS_COMPLETE : STATUS_MORE);
        return;
      }

      pendingRequest = null;
      rejectedRequest = null;
      pendingReply = null;
      sendReplyBytes(
        -1,
        encode({ ok: false, error: errorRecord(fault('EPROTO', 'Invalid syscall message')) }),
        maxBytes,
      );
    },
    dispose(): void {
      disposed = true;
      if (yieldTimer !== undefined) {
        clearTimeout(yieldTimer);
        yieldTimer = undefined;
      }
      pendingRequest = null;
      rejectedRequest = null;
      pendingReply = null;
    },
  };
}
