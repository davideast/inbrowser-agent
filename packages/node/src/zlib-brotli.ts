/*!
 * WebAssembly Brotli codec derived from wasm-brotli@2.0.2 and rust-brotli.
 *
 * MIT License
 * Copyright (c) 2019 Dylan Frankland
 * Copyright (c) 2016 Dropbox, Inc. / Brotli Authors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { version as wasmBrotliVersion } from 'wasm-brotli/package.json';
import {
  fetchWasmBytesSync,
  loadWasmModule,
  loadWasmModuleSync,
  readWasmCString,
} from './wasm-loader';
import type {
  CodecStepError,
  CompressionHandle,
  ParsedNumericParams,
  ZlibBase,
  ZlibCodecDeps,
  ZlibDefaultFlush,
} from './zlib';

const BROTLI_DECODE = 8;
const BROTLI_ENCODE = 9;
const BROTLI_OPERATION_PROCESS = 0;
const BROTLI_OPERATION_FLUSH = 1;
const BROTLI_OPERATION_FINISH = 2;
const BROTLI_DECODER_RESULT_ERROR = 0;
const BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT = 2;
const BROTLI_DECODER_ERROR_FORMAT_WINDOW_BITS = -13;
const BROTLI_PARAM_LGWIN = 2;
const BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING = 4;
const BROTLI_PARAM_LARGE_WINDOW = 6;
const BROTLI_PARAM_NPOSTFIX = 7;
const BROTLI_PARAM_NDIRECT = 8;
const BROTLI_DECODER_PARAM_LARGE_WINDOW = 1;
const Z_BUF_ERROR = -5;

const MAX_BROTLI_PARAM = BROTLI_PARAM_NDIRECT;
// wasm-brotli@2.0.2's 32-bit Rust encoder supports large windows up to 2^27 (128 MiB);
// LGWIN >= 28 overflows its 32-bit ring-buffer allocation and traps in WASM.
const MAX_WASM_ENCODER_LARGE_LGWIN = 27;

export const BROTLI_WASM_CACHE_KEY = `wasm-brotli@${wasmBrotliVersion}`;

interface BrotliWasmExports {
  memory: WebAssembly.Memory;
  __wbindgen_malloc(size: number): number;
  __wbindgen_free(ptr: number, size: number): void;
  BrotliEncoderCreateInstance(allocFunc: number, freeFunc: number, opaque: number): number;
  BrotliEncoderSetParameter(state: number, param: number, value: number): number;
  BrotliEncoderDestroyInstance(state: number): void;
  BrotliEncoderCompressStream(
    state: number,
    op: number,
    availableInPtr: number,
    nextInPtr: number,
    availableOutPtr: number,
    nextOutPtr: number,
    totalOutPtr: number,
  ): number;
  BrotliDecoderCreateInstance(allocFunc: number, freeFunc: number, opaque: number): number;
  BrotliDecoderSetParameter(state: number, param: number, value: number): void;
  BrotliDecoderDestroyInstance(state: number): void;
  BrotliDecoderDecompressStream(
    state: number,
    availableInPtr: number,
    nextInPtr: number,
    availableOutPtr: number,
    nextOutPtr: number,
    totalOutPtr: number,
  ): number;
  BrotliDecoderGetErrorCode(state: number): number;
  BrotliDecoderErrorString(code: number): number;
}

interface BrotliStateCleanup {
  wasm: BrotliWasmExports;
  mode: number;
  state: number;
}

const MAX_WASM_BUFFER = 0x3fffffff;

let sharedExports: BrotliWasmExports | undefined;
let liveInstances = 0;
const faultedExports = new WeakSet<BrotliWasmExports>();

function invalidateBrotliExports(wasm: BrotliWasmExports): void {
  faultedExports.add(wasm);
  if (sharedExports === wasm) {
    sharedExports = undefined;
    liveInstances = 0;
  }
}

function maybeReleaseBrotli(wasm: BrotliWasmExports): void {
  if (sharedExports !== wasm) return;
  if (liveInstances > 0) liveInstances--;
  if (liveInstances === 0 && wasm.memory.buffer.byteLength > 16 * 1024 * 1024) {
    faultedExports.add(wasm);
    sharedExports = undefined;
  }
}

const stateRegistry =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry<BrotliStateCleanup>(({ wasm, mode, state }) => {
        if (faultedExports.has(wasm)) return;
        try {
          if (mode === BROTLI_ENCODE) wasm.BrotliEncoderDestroyInstance(state);
          else wasm.BrotliDecoderDestroyInstance(state);
          maybeReleaseBrotli(wasm);
        } catch {
          invalidateBrotliExports(wasm);
        }
      })
    : undefined;

function instantiateBrotliModule(mod: WebAssembly.Module): BrotliWasmExports {
  if (sharedExports) return sharedExports;
  const instance = new WebAssembly.Instance(mod, {
    './wasm_brotli_browser.js': {
      __wbindgen_string_new: () => 0,
      __wbindgen_rethrow: (err: unknown) => {
        throw err;
      },
    },
  });
  // Safe: wasm-brotli@2.0.2 exports the exact C-ABI functions declared in BrotliWasmExports.
  sharedExports = instance.exports as unknown as BrotliWasmExports;
  liveInstances = 0;
  return sharedExports;
}

const BROTLI_WASM_URL = new URL('zlib-brotli.wasm', import.meta.url).href;

function ensureBrotliExportsSync(): BrotliWasmExports {
  if (sharedExports) return sharedExports;
  const mod = loadWasmModuleSync(() => fetchWasmBytesSync(BROTLI_WASM_URL), {
    cacheKey: BROTLI_WASM_CACHE_KEY,
  });
  return instantiateBrotliModule(mod);
}

async function ensureBrotliExportsAsync(): Promise<BrotliWasmExports> {
  if (sharedExports) return sharedExports;
  const mod = await loadWasmModule(BROTLI_WASM_URL, { cacheKey: BROTLI_WASM_CACHE_KEY });
  return instantiateBrotliModule(mod);
}

function brotliInvalidParam(key: string): RangeError & { code: string } {
  return Object.assign(new RangeError(`${key} is not a valid Brotli parameter`), {
    code: 'ERR_BROTLI_INVALID_PARAM',
  });
}

function brotliInitFailed(message = 'Initialization failed'): Error & { code: string } {
  return Object.assign(new Error(message), {
    code: 'ERR_ZLIB_INITIALIZATION_FAILED',
  });
}

const BROTLI_DEFAULT_FLUSH: ZlibDefaultFlush = {
  flush: BROTLI_OPERATION_PROCESS,
  finishFlush: BROTLI_OPERATION_FINISH,
  fullFlush: BROTLI_OPERATION_FLUSH,
};

// Apply LARGE_WINDOW (6) before LGWIN (2) so encoder window validation sees the active flag.
const ENCODER_PARAM_ORDER = [6, 0, 1, 2, 3, 4, 5, 7, 8];

export interface BrotliStreamConstructor {
  new (opts?: unknown): ZlibBase;
  (opts?: unknown): ZlibBase;
  prototype: ZlibBase;
}

export function createBrotliClasses(deps: ZlibCodecDeps): {
  BrotliCompress: BrotliStreamConstructor;
  BrotliDecompress: BrotliStreamConstructor;
} {
  const {
    Zlib: ZlibParent,
    ZlibBase: ZlibBaseParent,
    WasmCodecHandle,
    asZlibOptions,
    parseNumericParams,
    validateDictionary,
    warnNoNew,
    schedule,
    retain,
    processCallback,
    zlibOnError,
  } = deps;

  class BrotliHandle extends WasmCodecHandle<BrotliWasmExports> {
    #mode: number;
    #paramValues = new Uint32Array(MAX_BROTLI_PARAM + 1);
    #paramPresent = new Uint8Array(MAX_BROTLI_PARAM + 1);
    #writeState: Uint32Array = new Uint32Array(2);
    #wasm: BrotliWasmExports | null = null;
    #state = 0;
    #largeWindowDecode = false;
    #firstByteChecked = false;
    #poisoned = false;

    constructor(mode: number) {
      super('brotli', BROTLI_OPERATION_PROCESS, schedule, retain, zlibOnError);
      this.#mode = mode;
    }

    init(
      parsed: ParsedNumericParams,
      writeState: Uint32Array,
      onWriteComplete: (handle: CompressionHandle) => void,
    ): void {
      this.#writeState = writeState;
      this.bindProcessCallback(onWriteComplete);
      this.#paramValues.set(parsed.values);
      this.#paramPresent.set(parsed.present);

      for (let i = 0; i < parsed.present.length; i++) {
        if (parsed.present[i] === 0) continue;
        const val = parsed.values[i];
        if (this.#mode === BROTLI_ENCODE) {
          if (i === BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING && val !== 0 && val !== 1) {
            throw brotliInitFailed();
          }
          if (i === BROTLI_PARAM_LARGE_WINDOW) {
            this.#paramValues[i] = val !== 0 ? 1 : 0;
          } else if (val > 0x7fffffff) {
            throw brotliInitFailed();
          }
        } else {
          if (i > BROTLI_DECODER_PARAM_LARGE_WINDOW) throw brotliInitFailed();
          this.#paramValues[i] = val !== 0 ? 1 : 0;
        }
      }

      if (this.#mode === BROTLI_ENCODE) {
        const largeWin =
          this.#paramPresent[BROTLI_PARAM_LARGE_WINDOW] !== 0 &&
          this.#paramValues[BROTLI_PARAM_LARGE_WINDOW] !== 0;
        if (this.#paramPresent[BROTLI_PARAM_LGWIN] !== 0) {
          const lgwin = this.#paramValues[BROTLI_PARAM_LGWIN];
          if (largeWin) {
            if (lgwin < 10 || lgwin > MAX_WASM_ENCODER_LARGE_LGWIN) {
              throw brotliInitFailed();
            }
          } else {
            // Standard C libbrotli / Node clamp out-of-range non-large lgwin.
            this.#paramValues[BROTLI_PARAM_LGWIN] = Math.min(24, Math.max(10, lgwin));
          }
        }
      } else {
        this.#largeWindowDecode =
          this.#paramPresent[BROTLI_DECODER_PARAM_LARGE_WINDOW] !== 0 &&
          this.#paramValues[BROTLI_DECODER_PARAM_LARGE_WINDOW] !== 0;
      }
    }

    protected override peekWasm(): BrotliWasmExports | undefined {
      return sharedExports;
    }

    protected override getWasmSync(): BrotliWasmExports {
      return ensureBrotliExportsSync();
    }

    protected override getWasmAsync(): Promise<BrotliWasmExports> {
      return ensureBrotliExportsAsync();
    }

    #ensureState(wasm: BrotliWasmExports): number {
      if (this.#poisoned || faultedExports.has(wasm)) {
        this.#poisoned = true;
        throw brotliInitFailed('Brotli stream state was invalidated by a WebAssembly fault');
      }
      if (this.#state !== 0) {
        if (this.#wasm === wasm) return this.#state;
        stateRegistry?.unregister(this);
        this.#state = 0;
        this.#wasm = null;
        this.#poisoned = true;
        throw brotliInitFailed('Brotli stream state was invalidated by a WebAssembly fault');
      }

      const state =
        (this.#mode === BROTLI_ENCODE
          ? wasm.BrotliEncoderCreateInstance(0, 0, 0)
          : wasm.BrotliDecoderCreateInstance(0, 0, 0)) >>> 0;
      if (!state) {
        throw brotliInitFailed();
      }
      this.#wasm = wasm;
      this.#state = state;
      if (sharedExports === wasm) liveInstances++;
      stateRegistry?.register(this, { wasm, mode: this.#mode, state }, this);

      if (this.#mode === BROTLI_ENCODE) {
        for (const i of ENCODER_PARAM_ORDER) {
          if (this.#paramPresent[i] === 0) continue;
          // NPOSTFIX (7) and NDIRECT (8) succeed in Node's C libbrotli; wasm-brotli's
          // Rust C-shim omits those two cases in BrotliEncoderSetParameter.
          if (i === BROTLI_PARAM_NPOSTFIX || i === BROTLI_PARAM_NDIRECT) continue;
          const ok = wasm.BrotliEncoderSetParameter(state, i, this.#paramValues[i]);
          if (!ok) {
            this.destroyNativeState();
            throw brotliInitFailed();
          }
        }
      } else {
        for (let i = 0; i <= BROTLI_DECODER_PARAM_LARGE_WINDOW; i++) {
          if (this.#paramPresent[i] === 0) continue;
          wasm.BrotliDecoderSetParameter(state, i, this.#paramValues[i]);
        }
      }
      return state;
    }

    protected override destroyNativeState(): void {
      const wasm = this.#wasm;
      const state = this.#state;
      this.#state = 0;
      this.#wasm = null;
      this.#firstByteChecked = false;
      if (state !== 0 && wasm) {
        stateRegistry?.unregister(this);
        if (!faultedExports.has(wasm)) {
          try {
            if (this.#mode === BROTLI_ENCODE) {
              wasm.BrotliEncoderDestroyInstance(state);
            } else {
              wasm.BrotliDecoderDestroyInstance(state);
            }
            maybeReleaseBrotli(wasm);
          } catch {
            invalidateBrotliExports(wasm);
          }
        }
      }
    }

    protected override runStep(
      wasm: BrotliWasmExports,
      flush: number,
      input: Uint8Array,
      inOff: number,
      inLen: number,
      out: Uint8Array,
      outOff: number,
      outLen: number,
    ): CodecStepError | undefined {
      if (
        !Number.isSafeInteger(inLen) ||
        !Number.isSafeInteger(outLen) ||
        inLen < 0 ||
        outLen < 0 ||
        inLen > MAX_WASM_BUFFER ||
        outLen > MAX_WASM_BUFFER
      ) {
        throw brotliInitFailed('Brotli buffer size exceeds 32-bit WebAssembly bounds');
      }

      if (
        (faultedExports.has(wasm) || sharedExports !== wasm) &&
        !this.#poisoned &&
        this.#state === 0
      ) {
        wasm = ensureBrotliExportsSync();
      }

      const allocIn = Math.max(inLen, 1);
      const allocOut = Math.max(outLen, 1);
      let scratchPtr = 0;
      let inPtr = 0;
      let outPtr = 0;
      let trapped = false;

      try {
        const state = this.#ensureState(wasm);

        // In C libbrotli (DecodeWindowBits), bits 0..6 == 0b0010001 (0x11) signal a
        // large-window header, which is rejected immediately unless BROTLI_DECODER_PARAM_LARGE_WINDOW
        // was enabled (rust-brotli accepts large-window headers unconditionally by default).
        if (this.#mode === BROTLI_DECODE && !this.#firstByteChecked && inLen > 0) {
          this.#firstByteChecked = true;
          if (!this.#largeWindowDecode && (input[inOff] & 0x7f) === 0x11) {
            return {
              message: 'Decompression failed',
              code: 'ERR__ERROR_FORMAT_WINDOW_BITS',
              errno: BROTLI_DECODER_ERROR_FORMAT_WINDOW_BITS,
            };
          }
        }

        scratchPtr = wasm.__wbindgen_malloc(20) >>> 0;
        inPtr = wasm.__wbindgen_malloc(allocIn) >>> 0;
        outPtr = wasm.__wbindgen_malloc(allocOut) >>> 0;
        if (!scratchPtr || !inPtr || !outPtr) {
          throw brotliInitFailed('Brotli WebAssembly allocation failed');
        }

        const memBefore = new Uint8Array(wasm.memory.buffer);
        if (inLen > 0) {
          memBefore.set(input.subarray(inOff, inOff + inLen), inPtr);
        }
        const dvBefore = new DataView(wasm.memory.buffer);
        dvBefore.setUint32(scratchPtr, inLen, true);
        dvBefore.setUint32((scratchPtr + 4) >>> 0, inPtr, true);
        dvBefore.setUint32((scratchPtr + 8) >>> 0, outLen, true);
        dvBefore.setUint32((scratchPtr + 12) >>> 0, outPtr, true);
        dvBefore.setUint32((scratchPtr + 16) >>> 0, 0, true);

        let status: number;
        if (this.#mode === BROTLI_ENCODE) {
          status = wasm.BrotliEncoderCompressStream(
            state,
            flush,
            scratchPtr,
            (scratchPtr + 4) >>> 0,
            (scratchPtr + 8) >>> 0,
            (scratchPtr + 12) >>> 0,
            (scratchPtr + 16) >>> 0,
          );
        } else {
          status = wasm.BrotliDecoderDecompressStream(
            state,
            scratchPtr,
            (scratchPtr + 4) >>> 0,
            (scratchPtr + 8) >>> 0,
            (scratchPtr + 12) >>> 0,
            (scratchPtr + 16) >>> 0,
          );
        }

        const dvAfter = new DataView(wasm.memory.buffer);
        const availInAfter = dvAfter.getUint32(scratchPtr, true);
        const availOutAfter = dvAfter.getUint32((scratchPtr + 8) >>> 0, true);
        const produced = outLen - availOutAfter;
        if (produced > 0) {
          const memAfter = new Uint8Array(wasm.memory.buffer);
          out.set(memAfter.subarray(outPtr, (outPtr + produced) >>> 0), outOff);
        }

        this.#writeState[0] = availOutAfter;
        this.#writeState[1] = availInAfter;

        if (this.#mode === BROTLI_ENCODE) {
          if (!status) {
            return {
              message: 'Compression failed',
              code: 'ERR_BROTLI_COMPRESSION_FAILED',
              errno: -1,
            };
          }
          return undefined;
        }

        if (status === BROTLI_DECODER_RESULT_ERROR) {
          const errCode = wasm.BrotliDecoderGetErrorCode(state);
          let rawName = readWasmCString(
            wasm.memory,
            wasm.BrotliDecoderErrorString(errCode) >>> 0,
            'UNKNOWN',
          );
          if (rawName === 'ERROR_FORMAT_FL_SPACE') rawName = 'ERROR_FORMAT_CL_SPACE';
          const code = rawName.startsWith('_') ? `ERR_${rawName}` : `ERR__${rawName}`;
          return {
            message: 'Decompression failed',
            code,
            errno: errCode,
          };
        }

        if (
          flush === BROTLI_OPERATION_FINISH &&
          status === BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT
        ) {
          return {
            message: 'unexpected end of file',
            code: 'Z_BUF_ERROR',
            errno: Z_BUF_ERROR,
          };
        }

        return undefined;
      } catch (err) {
        const coded =
          err instanceof Error &&
          'code' in err &&
          typeof (err as Error & { code?: unknown }).code === 'string';
        if (!coded) {
          trapped = true;
          invalidateBrotliExports(wasm);
          stateRegistry?.unregister(this);
          this.#state = 0;
          this.#wasm = null;
        } else {
          this.destroyNativeState();
        }
        this.#poisoned = true;
        throw coded ? err : brotliInitFailed(err instanceof Error ? err.message : String(err));
      } finally {
        if (!trapped && !faultedExports.has(wasm)) {
          try {
            if (outPtr) wasm.__wbindgen_free(outPtr, allocOut);
            if (inPtr) wasm.__wbindgen_free(inPtr, allocIn);
            if (scratchPtr) wasm.__wbindgen_free(scratchPtr, 20);
          } catch {
            invalidateBrotliExports(wasm);
            stateRegistry?.unregister(this);
            this.#state = 0;
            this.#wasm = null;
            this.#poisoned = true;
          }
        }
      }
    }

    override reset(): void {
      this.guardReset();
      if (this.#poisoned) throw brotliInitFailed();
      // Constructor params persist on the handle per Node v24 ResetStream semantics;
      // the next write lazily recreates state and reapplies them.
      this.destroyNativeState();
    }
  }

  function Brotli(this: ZlibBase, opts: unknown, mode: number) {
    const options = asZlibOptions(opts);
    const parsed = parseNumericParams(options, MAX_BROTLI_PARAM, brotliInvalidParam);
    // wasm-brotli@2.0.2 predates BrotliDecoderAttachDictionary (RFC 9842 shared
    // dictionaries; its legacy encoder LZ77-prefix API also diverges once
    // pos + dict exceeds the backward window). Validate the option type and
    // ignore valid dictionaries to keep `params`/`reset` callers working; see
    // docs/guide/limits.md for the cross-peer interop caveat.
    validateDictionary(options?.dictionary);
    const handle = new BrotliHandle(mode);
    const writeState = new Uint32Array(2);
    handle.init(parsed, writeState, processCallback);
    Reflect.apply(ZlibBaseParent as unknown as CallableFunction, this, [
      options,
      mode,
      handle,
      BROTLI_DEFAULT_FLUSH,
      writeState,
    ]);
  }
  Object.setPrototypeOf(Brotli.prototype, ZlibParent.prototype);
  Object.setPrototypeOf(Brotli, ZlibParent);
  Object.defineProperty(Brotli, 'name', { value: 'Brotli', configurable: true });

  const BrotliCompress = function BrotliCompress(this: unknown, opts?: unknown) {
    if (!(this instanceof BrotliCompress)) {
      warnNoNew('BrotliCompress');
      return Reflect.construct(BrotliCompress, [opts]);
    }
    Brotli.call(this as ZlibBase, opts, BROTLI_ENCODE);
    return undefined;
  } as unknown as BrotliStreamConstructor;
  Object.setPrototypeOf(BrotliCompress.prototype, Brotli.prototype);
  Object.setPrototypeOf(BrotliCompress, Brotli);
  Object.defineProperty(BrotliCompress, 'name', { value: 'BrotliCompress', configurable: true });

  const BrotliDecompress = function BrotliDecompress(this: unknown, opts?: unknown) {
    if (!(this instanceof BrotliDecompress)) {
      warnNoNew('BrotliDecompress');
      return Reflect.construct(BrotliDecompress, [opts]);
    }
    Brotli.call(this as ZlibBase, opts, BROTLI_DECODE);
    return undefined;
  } as unknown as BrotliStreamConstructor;
  Object.setPrototypeOf(BrotliDecompress.prototype, Brotli.prototype);
  Object.setPrototypeOf(BrotliDecompress, Brotli);
  Object.defineProperty(BrotliDecompress, 'name', {
    value: 'BrotliDecompress',
    configurable: true,
  });

  return { BrotliCompress, BrotliDecompress };
}
