import { Buffer } from 'buffer';

/**
 * ES2022 replacement for `to-buffer` used by `sha.js`, avoiding its dead
 * `ArrayBuffer.isView` fallback tree (`typed-array-buffer` -> `get-intrinsic`).
 */
export function toBuffer(data: unknown, encoding?: BufferEncoding): Buffer {
  if (Buffer.isBuffer(data)) {
    if (data.constructor && !('isBuffer' in data)) {
      return Buffer.from(data);
    }
    return data;
  }
  if (typeof data === 'string') {
    return Buffer.from(data, encoding);
  }
  if (ArrayBuffer.isView(data)) {
    if (data.byteLength === 0) return Buffer.alloc(0);
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) {
      const value: unknown = data[i];
      if (typeof value !== 'number' || value < 0 || value > 255 || ~~value !== value) {
        throw new RangeError('Array items must be numbers in the range 0-255.');
      }
    }
    return Buffer.from(data);
  }
  throw new TypeError(
    'The "data" argument must be a string, an Array, a Buffer, a Uint8Array, or a DataView.',
  );
}
