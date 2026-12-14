import { invalidArgType, nodeError } from './node-errors';

function invalidThis(): TypeError {
  return nodeError(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type TextDecoder');
}

function validateDict(options: unknown): Record<string, unknown> | undefined {
  if (options === undefined || options === null) return undefined;
  if (typeof options !== 'object' && typeof options !== 'function') {
    throw invalidArgType('options', 'object', options);
  }
  return options as Record<string, unknown>;
}

let installed = false;

export function installWhatwgEncoding(): void {
  if (installed) return;
  installed = true;
  const Orig = globalThis.TextDecoder;
  if (typeof Orig !== 'function') return;
  const proto = Orig.prototype;
  const origDecode = proto.decode;
  const origEncodingGet = Object.getOwnPropertyDescriptor(proto, 'encoding')?.get;
  if (typeof origDecode !== 'function' || typeof origEncodingGet !== 'function') return;

  const brandEncoding = (self: unknown): string => {
    try {
      return Reflect.apply(origEncodingGet, self, []) as string;
    } catch {
      throw invalidThis();
    }
  };

  const MAX_CACHED_LABELS = 256;
  const validLabels = new Set<string>(['utf-8', 'utf8', 'utf-16le', 'latin1', 'ascii']);
  const notSupported = (label: string, err: unknown): never => {
    if (err instanceof RangeError) {
      throw nodeError(
        RangeError,
        'ERR_ENCODING_NOT_SUPPORTED',
        `The "${label}" encoding is not supported`,
      );
    }
    throw err;
  };

  function WrappedTextDecoder(this: unknown, encoding?: unknown, options?: unknown): TextDecoder {
    if (!new.target) {
      throw new TypeError("Class constructor TextDecoder cannot be invoked without 'new'");
    }
    const label = encoding === undefined ? 'utf-8' : `${encoding as string}`;
    const dict = validateDict(options);
    const isDirect = new.target === WrappedTextDecoder;
    if (!dict) {
      try {
        const inst = isDirect
          ? new Orig(label)
          : (Reflect.construct(Orig, [label], new.target) as TextDecoder);
        if (validLabels.size < MAX_CACHED_LABELS) validLabels.add(label);
        return inst;
      } catch (err) {
        return notSupported(label, err);
      }
    }
    // Validate unknown labels before reading dict.fatal/ignoreBOM getters.
    if (!validLabels.has(label)) {
      try {
        new Orig(label);
      } catch (err) {
        notSupported(label, err);
      }
      if (validLabels.size < MAX_CACHED_LABELS) validLabels.add(label);
    }
    const fatal = Boolean(dict.fatal);
    const ignoreBOM = Boolean(dict.ignoreBOM);
    return isDirect
      ? new Orig(label, { fatal, ignoreBOM })
      : (Reflect.construct(Orig, [label, { fatal, ignoreBOM }], new.target) as TextDecoder);
  }
  Object.defineProperty(WrappedTextDecoder, 'name', { configurable: true, value: 'TextDecoder' });
  Object.defineProperty(WrappedTextDecoder, 'length', { configurable: true, value: 0 });
  Object.defineProperty(WrappedTextDecoder, 'prototype', {
    value: proto,
    writable: false,
    enumerable: false,
    configurable: false,
  });
  Object.defineProperty(proto, 'constructor', {
    value: WrappedTextDecoder,
    writable: true,
    enumerable: false,
    configurable: true,
  });

  const hasSAB = typeof SharedArrayBuffer === 'function';
  const nativeIsView = ArrayBuffer.isView;
  const STREAM_TRUE: TextDecodeOptions = Object.freeze({ stream: true });
  const decode = {
    decode(this: unknown, input?: unknown, options?: unknown): string {
      const hasOptions = options !== undefined;
      const checkedEnc = hasOptions ? brandEncoding(this) : undefined;
      let source: BufferSource | undefined;
      if (input !== undefined) {
        if (nativeIsView(input)) {
          source =
            hasSAB && input.buffer instanceof SharedArrayBuffer
              ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength).slice()
              : (input as ArrayBufferView<ArrayBuffer>);
        } else if (input instanceof ArrayBuffer) {
          source = input;
        } else if (hasSAB && input instanceof SharedArrayBuffer) {
          source = new Uint8Array(input).slice();
        } else {
          if (checkedEnc === undefined) brandEncoding(this);
          throw nodeError(
            TypeError,
            'ERR_INVALID_ARG_TYPE',
            'The "list" argument must be an instance of SharedArrayBuffer, ArrayBuffer or ArrayBufferView.',
          );
        }
      }
      if (!hasOptions) {
        try {
          return source === undefined
            ? origDecode.call(this as TextDecoder)
            : origDecode.call(this as TextDecoder, source);
        } catch (err) {
          const enc = brandEncoding(this);
          if (err instanceof TypeError) {
            throw nodeError(
              TypeError,
              'ERR_ENCODING_INVALID_ENCODED_DATA',
              `The encoded data was not valid for encoding ${enc}`,
            );
          }
          throw err;
        }
      }
      const dict = validateDict(options);
      const stream = dict ? Boolean(dict.stream) : false;
      try {
        if (stream) return origDecode.call(this as TextDecoder, source, STREAM_TRUE);
        return source === undefined
          ? origDecode.call(this as TextDecoder)
          : origDecode.call(this as TextDecoder, source);
      } catch (err) {
        if (err instanceof TypeError) {
          throw nodeError(
            TypeError,
            'ERR_ENCODING_INVALID_ENCODED_DATA',
            `The encoded data was not valid for encoding ${checkedEnc}`,
          );
        }
        throw err;
      }
    },
  }.decode;
  Object.defineProperty(decode, 'length', { configurable: true, value: 0 });
  Object.defineProperty(proto, 'decode', {
    value: decode,
    writable: true,
    enumerable: true,
    configurable: true,
  });

  for (const prop of ['encoding', 'fatal', 'ignoreBOM'] as const) {
    const desc = Object.getOwnPropertyDescriptor(proto, prop);
    const origGet = desc?.get;
    if (typeof origGet !== 'function') continue;
    const getter = {
      [prop](this: unknown): unknown {
        try {
          return Reflect.apply(origGet, this, []);
        } catch {
          throw invalidThis();
        }
      },
    }[prop];
    Object.defineProperty(getter, 'name', { configurable: true, value: `get ${prop}` });
    Object.defineProperty(proto, prop, {
      get: getter,
      set: undefined,
      enumerable: true,
      configurable: true,
    });
  }

  Object.defineProperty(globalThis, 'TextDecoder', {
    value: WrappedTextDecoder,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}
