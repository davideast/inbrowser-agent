import type { Buffer as BaseBuffer } from 'buffer';
import type { EventEmitter } from 'events';
import { isAscii, isUtf8 } from '../buffer-checks';
import { getGuestBuffer, stringLength } from '../buffer-encoding';
import {
  BUFFER_MAX_LENGTH,
  BUFFER_MAX_STRING_LENGTH,
  SlowBuffer as BaseSlowBuffer,
  type SlowBufferConstructor,
  getInspectMaxBytes,
  installBufferStatics,
  resolveObjectURL,
  setInspectMaxBytes,
  transcode,
} from '../buffer-extras';

export interface BufferBuiltinDeps {
  process?: EventEmitter & { emitWarning?: unknown; noDeprecation?: unknown };
  retain?: () => () => void;
}

const SLOW_BUFFER_DEPRECATION = 'SlowBuffer() is deprecated. Please use Buffer.allocUnsafeSlow()';

function makeDeprecatedSlowBuffer(proc: BufferBuiltinDeps['process']): SlowBufferConstructor {
  let warned = false;
  function SlowBuffer(size: number): Buffer {
    if (!warned && proc && !proc.noDeprecation && typeof proc.emitWarning === 'function') {
      warned = true;
      Reflect.apply(proc.emitWarning, proc, [
        SLOW_BUFFER_DEPRECATION,
        'DeprecationWarning',
        'DEP0030',
      ]);
    }
    return BaseSlowBuffer(size);
  }
  Object.setPrototypeOf(SlowBuffer.prototype, Uint8Array.prototype);
  Object.setPrototypeOf(SlowBuffer, Uint8Array);
  return SlowBuffer as unknown as SlowBufferConstructor;
}

export function createBufferBuiltin(deps: BufferBuiltinDeps = {}) {
  installBufferStatics();
  const Buffer = getGuestBuffer();
  if (typeof Reflect.get(Buffer, 'stringLength') !== 'function') {
    Object.defineProperty(Buffer, 'stringLength', {
      value: stringLength,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  setInspectMaxBytes(50);

  const SlowBuffer =
    deps.process && typeof deps.process.emitWarning === 'function'
      ? makeDeprecatedSlowBuffer(deps.process)
      : BaseSlowBuffer;

  const bufferConstants = Object.defineProperties(
    {} as { readonly MAX_LENGTH: number; readonly MAX_STRING_LENGTH: number },
    {
      MAX_LENGTH: {
        value: BUFFER_MAX_LENGTH,
        writable: false,
        enumerable: true,
        configurable: false,
      },
      MAX_STRING_LENGTH: {
        value: BUFFER_MAX_STRING_LENGTH,
        writable: false,
        enumerable: true,
        configurable: false,
      },
    },
  );

  // Match Node v24.23.0's exact enumerable key order and property descriptors.
  const mod = {
    Buffer,
    SlowBuffer,
    transcode,
    isUtf8,
    isAscii,
    kMaxLength: BUFFER_MAX_LENGTH,
    kStringMaxLength: BUFFER_MAX_STRING_LENGTH,
    btoa: globalThis.btoa,
    atob: globalThis.atob,
    // Invariant: Object.defineProperties below defines constants, INSPECT_MAX_BYTES, Blob, resolveObjectURL, and File.
  } as {
    Buffer: typeof BaseBuffer;
    SlowBuffer: SlowBufferConstructor;
    transcode: typeof transcode;
    isUtf8: typeof isUtf8;
    isAscii: typeof isAscii;
    kMaxLength: number;
    kStringMaxLength: number;
    btoa: typeof globalThis.btoa;
    atob: typeof globalThis.atob;
    readonly constants: { readonly MAX_LENGTH: number; readonly MAX_STRING_LENGTH: number };
    INSPECT_MAX_BYTES: number;
    Blob: typeof globalThis.Blob;
    resolveObjectURL: typeof resolveObjectURL;
    File: typeof globalThis.File;
  };

  Object.defineProperties(mod, {
    constants: {
      value: bufferConstants,
      writable: false,
      enumerable: true,
      configurable: false,
    },
    INSPECT_MAX_BYTES: {
      get() {
        return getInspectMaxBytes();
      },
      set(val: unknown) {
        setInspectMaxBytes(val);
      },
      enumerable: true,
      configurable: true,
    },
    Blob: {
      value: globalThis.Blob,
      writable: true,
      enumerable: true,
      configurable: true,
    },
    resolveObjectURL: {
      value: resolveObjectURL,
      writable: true,
      enumerable: true,
      configurable: true,
    },
    File: {
      value: globalThis.File,
      writable: true,
      enumerable: true,
      configurable: true,
    },
  });

  return mod;
}
