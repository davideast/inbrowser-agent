/*!
 * WebAssembly Zstandard codec derived from @oneidentity/zstd-js@1.0.3 and Zstandard (libzstd).
 *
 * MIT License
 * Copyright (c) 2022 One Identity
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
 *
 * ---
 *
 * BSD License (Zstandard / libzstd)
 * For Zstandard software
 * Copyright (c) Meta Platforms, Inc. and affiliates. All rights reserved.
 *
 * Redistribution and use in source and binary forms, with or without modification,
 * are permitted provided that the following conditions are met:
 *  * Redistributions of source code must retain the above copyright notice, this
 *    list of conditions and the following disclaimer.
 *  * Redistributions in binary form must reproduce the above copyright notice,
 *    this list of conditions and the following disclaimer in the documentation
 *    and/or other materials provided with the distribution.
 *  * Neither the name Facebook, nor Meta, nor the names of its contributors may
 *    be used to endorse or promote products derived from this software without
 *    specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
 * ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
 * WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR
 * ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
 * (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
 * LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
 * ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
 * (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
 * SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
 */

import { version as zstdJsVersion } from '@oneidentity/zstd-js/package.json';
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

const ZSTD_COMPRESS = 10;
const ZSTD_DECOMPRESS = 11;
const ZSTD_e_continue = 0;
const ZSTD_e_flush = 1;
const ZSTD_e_end = 2;

const MAX_ZSTD_CPARAM = 402;
const MAX_ZSTD_DPARAM = 100;

const ZSTD_MAGIC_NUMBER = 0xfd2fb528;
const ZSTD_MAGIC_SKIPPABLE_START = 0x184d2a50;
const ZSTD_MAGIC_SKIPPABLE_MASK = 0xfffffff0;

const ZSTD_ERROR_NAMES: ReadonlyMap<number, string> = new Map<number, string>([
  [0, 'ZSTD_error_no_error'],
  [1, 'ZSTD_error_GENERIC'],
  [10, 'ZSTD_error_prefix_unknown'],
  [12, 'ZSTD_error_version_unsupported'],
  [14, 'ZSTD_error_frameParameter_unsupported'],
  [16, 'ZSTD_error_frameParameter_windowTooLarge'],
  [20, 'ZSTD_error_corruption_detected'],
  [22, 'ZSTD_error_checksum_wrong'],
  [24, 'ZSTD_error_literals_headerWrong'],
  [30, 'ZSTD_error_dictionary_corrupted'],
  [32, 'ZSTD_error_dictionary_wrong'],
  [34, 'ZSTD_error_dictionaryCreation_failed'],
  [40, 'ZSTD_error_parameter_unsupported'],
  [41, 'ZSTD_error_parameter_combination_unsupported'],
  [42, 'ZSTD_error_parameter_outOfBound'],
  [44, 'ZSTD_error_tableLog_tooLarge'],
  [46, 'ZSTD_error_maxSymbolValue_tooLarge'],
  [48, 'ZSTD_error_maxSymbolValue_tooSmall'],
  [50, 'ZSTD_error_stabilityCondition_notRespected'],
  [60, 'ZSTD_error_stage_wrong'],
  [62, 'ZSTD_error_init_missing'],
  [64, 'ZSTD_error_memory_allocation'],
  [66, 'ZSTD_error_workSpace_tooSmall'],
  [70, 'ZSTD_error_dstSize_tooSmall'],
  [72, 'ZSTD_error_srcSize_wrong'],
  [74, 'ZSTD_error_dstBuffer_null'],
  [80, 'ZSTD_error_noForwardProgress_destFull'],
  [82, 'ZSTD_error_noForwardProgress_inputEmpty'],
]);

export const ZSTD_WASM_CACHE_KEY = `@oneidentity/zstd-js@${zstdJsVersion}`;

interface ZstdWasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors(): void;
  malloc(size: number): number;
  free(ptr: number): void;
  ZSTD_isError(code: number): number;
  ZSTD_getErrorName(code: number): number;
  ZSTD_CCtx_setParameter(cctx: number, param: number, value: number): number;
  ZSTD_createCStream(): number;
  ZSTD_freeCStream(cctx: number): number;
  ZSTD_initCStream(cctx: number, compressionLevel: number): number;
  ZSTD_compressStream2_simpleArgs(
    cctx: number,
    dst: number,
    dstCapacity: number,
    dstPosPtr: number,
    src: number,
    srcSize: number,
    srcPosPtr: number,
    endOp: number,
  ): number;
  ZSTD_createDStream(): number;
  ZSTD_freeDStream(dctx: number): number;
  ZSTD_initDStream(dctx: number): number;
  ZSTD_decompressStream_simpleArgs(
    dctx: number,
    dst: number,
    dstCapacity: number,
    dstPosPtr: number,
    src: number,
    srcSize: number,
    srcPosPtr: number,
  ): number;
}

interface ZstdStateCleanup {
  wasm: ZstdWasmExports;
  mode: number;
  ctx: number;
}

const MAX_WASM_BUFFER = 0x3fffffff;
// zstd-js is compiled as 32-bit WebAssembly without ZSTD_DCtx_setParameter, so
// streaming decode is fixed at the 128 MiB default (windowLog 27). Cap cparam
// and dparam validation symmetrically at construction so shim-produced frames
// always round-trip and raised decode limits are never silently ignored.
const MAX_WASM_WINDOWLOG = 27;

let sharedExports: ZstdWasmExports | undefined;
let liveContexts = 0;
const faultedExports = new WeakSet<ZstdWasmExports>();

function invalidateZstdExports(wasm: ZstdWasmExports): void {
  faultedExports.add(wasm);
  if (sharedExports === wasm) {
    sharedExports = undefined;
    liveContexts = 0;
  }
}

function maybeReleaseZstd(wasm: ZstdWasmExports): void {
  if (sharedExports !== wasm) return;
  if (liveContexts > 0) liveContexts--;
  if (liveContexts === 0 && wasm.memory.buffer.byteLength > 16 * 1024 * 1024) {
    faultedExports.add(wasm);
    sharedExports = undefined;
  }
}

const ctxRegistry =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry<ZstdStateCleanup>(({ wasm, mode, ctx }) => {
        if (faultedExports.has(wasm)) return;
        try {
          if (mode === ZSTD_COMPRESS) wasm.ZSTD_freeCStream(ctx);
          else wasm.ZSTD_freeDStream(ctx);
          maybeReleaseZstd(wasm);
        } catch {
          invalidateZstdExports(wasm);
        }
      })
    : undefined;

function instantiateZstdModule(mod: WebAssembly.Module): ZstdWasmExports {
  if (sharedExports) return sharedExports;
  const holder: { memory?: WebAssembly.Memory } = {};
  const instance = new WebAssembly.Instance(mod, {
    env: {
      emscripten_resize_heap: (rawRequestedSize: number): number => {
        const mem = holder.memory;
        if (!mem) return 0;
        const requestedSize = rawRequestedSize >>> 0;
        const currentBytes = mem.buffer.byteLength;
        if (requestedSize <= currentBytes) return 1;
        const pagesNeeded = Math.ceil((requestedSize - currentBytes) / 65536);
        try {
          mem.grow(pagesNeeded);
          return 1;
        } catch {
          return 0;
        }
      },
      emscripten_memcpy_big: (dest: number, src: number, num: number): void => {
        const mem = holder.memory;
        if (!mem) return;
        const uSrc = src >>> 0;
        new Uint8Array(mem.buffer).copyWithin(dest >>> 0, uSrc, uSrc + (num >>> 0));
      },
      setTempRet0: (): void => {},
    },
  });
  // Safe: @oneidentity/zstd-js@1.0.3 WASM binary exports the exact Emscripten C-ABI in ZstdWasmExports.
  const exports = instance.exports as unknown as ZstdWasmExports;
  holder.memory = exports.memory;
  exports.__wasm_call_ctors();
  sharedExports = exports;
  liveContexts = 0;
  return exports;
}

const ZSTD_WASM_URL = new URL('zlib-zstd.wasm', import.meta.url).href;

function ensureZstdExportsSync(): ZstdWasmExports {
  if (sharedExports) return sharedExports;
  const mod = loadWasmModuleSync(() => fetchWasmBytesSync(ZSTD_WASM_URL), {
    cacheKey: ZSTD_WASM_CACHE_KEY,
  });
  return instantiateZstdModule(mod);
}

async function ensureZstdExportsAsync(): Promise<ZstdWasmExports> {
  if (sharedExports) return sharedExports;
  const mod = await loadWasmModule(ZSTD_WASM_URL, { cacheKey: ZSTD_WASM_CACHE_KEY });
  return instantiateZstdModule(mod);
}

function zstdInvalidParam(key: string): RangeError & { code: string } {
  return Object.assign(new RangeError(`${key} is not a valid zstd parameter`), {
    code: 'ERR_ZSTD_INVALID_PARAM',
  });
}

function zstdParamSetFailed(): Error & { code: string } {
  return Object.assign(new Error('Setting parameter failed'), {
    code: 'ERR_ZLIB_INITIALIZATION_FAILED',
  });
}

function zstdInitFailed(message = 'Could not initialize zstd instance'): Error & { code: string } {
  return Object.assign(new Error(message), {
    code: 'ERR_ZLIB_INITIALIZATION_FAILED',
  });
}

function zstdWasmLimit(name: string, max: number, received: number): Error & { code: string } {
  return Object.assign(
    new RangeError(`32-bit WebAssembly zstd supports ${name} up to ${max} (received ${received})`),
    { code: 'ENOSYS' },
  );
}

// Returns 'ok', 'invalid', or the wasm-narrower maximum when signedVal would be
// accepted by 64-bit Node but exceeds the bundled 32-bit WASM build's support.
function checkZstdCParamValue(key: number, signedVal: number): 'ok' | 'invalid' | number {
  switch (key) {
    case 100: // ZSTD_c_compressionLevel
      return 'ok';
    case 101: // ZSTD_c_windowLog
      if (signedVal === 0 || (signedVal >= 10 && signedVal <= MAX_WASM_WINDOWLOG)) return 'ok';
      if (signedVal > MAX_WASM_WINDOWLOG && signedVal <= 31) return MAX_WASM_WINDOWLOG;
      return 'invalid';
    case 102: // ZSTD_c_hashLog
    case 161: // ZSTD_c_ldmHashLog
      return signedVal === 0 || (signedVal >= 6 && signedVal <= 30) ? 'ok' : 'invalid';
    case 103: // ZSTD_c_chainLog
      if (signedVal === 0 || (signedVal >= 6 && signedVal <= 29)) return 'ok';
      if (signedVal === 30) return 29;
      return 'invalid';
    case 104: // ZSTD_c_searchLog
      if (signedVal >= 0 && signedVal <= 29) return 'ok';
      if (signedVal === 30) return 29;
      return 'invalid';
    case 105: // ZSTD_c_minMatch
      return signedVal === 0 || (signedVal >= 3 && signedVal <= 7) ? 'ok' : 'invalid';
    case 106: // ZSTD_c_targetLength
      return signedVal >= 0 && signedVal <= 131072 ? 'ok' : 'invalid';
    case 107: // ZSTD_c_strategy
      return signedVal >= 0 && signedVal <= 9 ? 'ok' : 'invalid';
    case 160: // ZSTD_c_enableLongDistanceMatching
      return signedVal >= 0 && signedVal <= 2 ? 'ok' : 'invalid';
    case 162: // ZSTD_c_ldmMinMatch
      return signedVal === 0 || (signedVal >= 4 && signedVal <= 4096) ? 'ok' : 'invalid';
    case 163: // ZSTD_c_ldmBucketSizeLog
      return signedVal >= 0 && signedVal <= 8 ? 'ok' : 'invalid';
    case 164: // ZSTD_c_ldmHashRateLog
      if (signedVal >= 0 && signedVal <= 24) return 'ok';
      if (signedVal === 25) return 24;
      return 'invalid';
    case 200: // ZSTD_c_contentSizeFlag
    case 201: // ZSTD_c_checksumFlag
    case 202: // ZSTD_c_dictIDFlag
    case 400: // ZSTD_c_nbWorkers
    case 401: // ZSTD_c_jobSize
    case 402: // ZSTD_c_overlapLog
      return 'ok';
    default:
      return 'invalid';
  }
}

function checkZstdDParamValue(key: number, signedVal: number): 'ok' | 'invalid' | number {
  if (key !== 100) return 'invalid'; // ZSTD_d_windowLogMax
  if (signedVal === 0 || (signedVal >= 10 && signedVal <= MAX_WASM_WINDOWLOG)) return 'ok';
  if (signedVal > MAX_WASM_WINDOWLOG && signedVal <= 31) return MAX_WASM_WINDOWLOG;
  return 'invalid';
}

/**
 * Walks Zstd RFC 8878 section 3.1.1 3-byte block headers to verify whether a
 * complete compressed frame is already present in `buf[off .. off + len]`
 * (matching `libzstd`'s `ZSTD_findFrameCompressedSize` single-pass shortcut check).
 */
function findCompleteZstdFrameSize(
  buf: Uint8Array,
  off: number,
  len: number,
  headerSize: number,
  hasChecksum: boolean,
): number | 'corrupt' | null {
  let pos = headerSize;
  while (true) {
    if (pos + 3 > len) return null;
    const bh = buf[off + pos] | (buf[off + pos + 1] << 8) | (buf[off + pos + 2] << 16);
    const lastBlock = bh & 1;
    const blockType = (bh >>> 1) & 3;
    const blockSize = bh >>> 3;
    if (blockType === 3 || blockSize > 131072) return 'corrupt';
    pos += 3 + (blockType === 1 ? 1 : blockSize);
    if (pos > len) return null;
    if (lastBlock === 1) {
      const total = pos + (hasChecksum ? 4 : 0);
      return total <= len ? total : null;
    }
  }
}

const WINDOW_TOO_LARGE_ERR: CodecStepError = {
  message: 'Frame requires too much memory for decoding',
  code: 'ZSTD_error_frameParameter_windowTooLarge',
  errno: 16,
};

function checkWindowLogMax(
  header: Uint8Array,
  headerLen: number,
  windowLogMax: number,
  outLen: number,
  freshFrameStart: boolean,
  input: Uint8Array,
  inOff: number,
  inLen: number,
): 'need_more' | 'ok' | CodecStepError {
  if (headerLen < 4) return 'need_more';
  const magic = (header[0] | (header[1] << 8) | (header[2] << 16) | (header[3] << 24)) >>> 0;
  if ((magic & ZSTD_MAGIC_SKIPPABLE_MASK) >>> 0 === ZSTD_MAGIC_SKIPPABLE_START) {
    // Skippable frames allocate zero window memory; #headerChecked resets when ret === 0.
    return 'ok';
  }
  if (magic !== ZSTD_MAGIC_NUMBER) {
    // Let libzstd report ZSTD_error_prefix_unknown on corrupt magic for the first frame.
    return 'ok';
  }
  if (headerLen < 5) return 'need_more';

  const fhd = header[4];
  const singleSegment = ((fhd >>> 5) & 1) === 1;
  const hasChecksum = ((fhd >>> 2) & 1) === 1;
  const dictIdFlag = fhd & 3;
  const dictBytes = dictIdFlag === 3 ? 4 : dictIdFlag;
  const fcsFlag = fhd >>> 6;
  const fcsBytes = fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag;
  const needed = 5 + (singleSegment ? 0 : 1) + dictBytes + fcsBytes;
  if (headerLen < needed) return 'need_more';

  // Reserved bit 3 fails header parsing before streaming window allocation or shortcut.
  if ((fhd & 0x08) !== 0) {
    return {
      message: 'Unsupported frame parameter',
      code: 'ZSTD_error_frameParameter_unsupported',
      errno: 14,
    };
  }

  let fcs: number | undefined;
  if (fcsBytes > 0) {
    const fcsOff = 5 + (singleSegment ? 0 : 1) + dictBytes;
    const dv = new DataView(header.buffer, header.byteOffset, header.byteLength);
    if (fcsBytes === 1) fcs = header[fcsOff];
    else if (fcsBytes === 2) fcs = dv.getUint16(fcsOff, true) + 256;
    else if (fcsBytes === 4) fcs = dv.getUint32(fcsOff, true);
    else if (fcsBytes === 8) {
      const big = dv.getBigUint64(fcsOff, true);
      fcs = big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number.POSITIVE_INFINITY;
    }
  }

  let windowSize: number;
  if (singleSegment) {
    windowSize = fcs ?? 0;
  } else {
    const wd = header[5];
    const exp = wd >>> 3;
    const mant = wd & 7;
    const base = 2 ** (10 + exp);
    windowSize = base + (base / 8) * mant;
  }

  const maxWin = 2 ** windowLogMax;
  if (windowSize <= maxWin) return 'ok';

  // Matching libzstd ZSTD_decompressStream: frames with a known content size bypass
  // window-buffer allocation when the entire compressed frame is present at frame
  // start and `fcs <= outLen`. A corrupt/reserved block also rejects the shortcut
  // and must not fall through to default-window streaming under a tighter cap.
  if (
    freshFrameStart &&
    fcs !== undefined &&
    fcs <= outLen &&
    typeof findCompleteZstdFrameSize(input, inOff, inLen, needed, hasChecksum) === 'number'
  ) {
    return 'ok';
  }
  return { ...WINDOW_TOO_LARGE_ERR };
}

function isValidMagicPrefix(buf: Uint8Array, len: number): boolean {
  if (len <= 0) return true;
  const b0 = buf[0];
  if (b0 === 0x28) {
    if (len >= 2 && buf[1] !== 0xb5) return false;
    if (len >= 3 && buf[2] !== 0x2f) return false;
    if (len >= 4 && buf[3] !== 0xfd) return false;
    return true;
  }
  if ((b0 & 0xf0) === 0x50) {
    if (len >= 2 && buf[1] !== 0x2a) return false;
    if (len >= 3 && buf[2] !== 0x4d) return false;
    if (len >= 4 && buf[3] !== 0x18) return false;
    return true;
  }
  return false;
}

function pledgedWindowLog(pledge: number): number {
  if (pledge <= 1024) return 10;
  let wl = 10;
  let cap = 1024;
  while (cap < pledge && wl < 53) {
    wl++;
    cap *= 2;
  }
  return wl;
}

/**
 * wasm-zstd does not export ZSTD_CCtx_setPledgedSrcSize. For frames opened via
 * continue/flush (unbuffered `e_end`-at-start already embeds fcs from srcSize),
 * patch content size (and single-segment when pledge fits the window) into the
 * frame header; checksum/block validity are unaffected since body matches pledge.
 */
function rewritePledgedHeader(raw: Uint8Array, pledge: number): Uint8Array | null {
  if (raw.byteLength < 5) return null;
  if (raw[0] !== 0x28 || raw[1] !== 0xb5 || raw[2] !== 0x2f || raw[3] !== 0xfd) return null;
  const oldFhd = raw[4];
  if ((oldFhd & 3) !== 0) return null;
  const oldSs = (oldFhd & 0x20) !== 0;
  const oldFcsFlag = oldFhd >>> 6;
  const oldFcsBytes = oldFcsFlag === 0 ? (oldSs ? 1 : 0) : 1 << oldFcsFlag;
  if (oldFcsBytes > 0) return null;
  if (raw.byteLength < 6) return null;
  const wd = raw[5];
  const base = 2 ** (10 + (wd >>> 3));
  const actualWindow = base + (base / 8) * (wd & 7);
  const singleSeg = pledge <= actualWindow;

  let fcsFlag: number;
  let fcsBytes: number[];
  if (singleSeg && pledge <= 255) {
    fcsFlag = 0;
    fcsBytes = [pledge];
  } else if (pledge >= 256 && pledge <= 65791) {
    const v = pledge - 256;
    fcsFlag = 1;
    fcsBytes = [v & 0xff, (v >>> 8) & 0xff];
  } else if (pledge <= 0xffffffff) {
    const u = pledge >>> 0;
    fcsFlag = 2;
    fcsBytes = [u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff];
  } else {
    fcsFlag = 3;
    fcsBytes = [];
    let b = BigInt(pledge);
    for (let i = 0; i < 8; i++) {
      fcsBytes.push(Number(b & 0xffn));
      b >>= 8n;
    }
  }

  const newHeaderLen = 5 + (singleSeg ? 0 : 1) + fcsBytes.length;
  const out = new Uint8Array(newHeaderLen + raw.byteLength - 6);
  out[0] = 0x28;
  out[1] = 0xb5;
  out[2] = 0x2f;
  out[3] = 0xfd;
  out[4] = (oldFhd & 0x04) | (singleSeg ? 0x20 : 0) | (fcsFlag << 6);
  let off = 5;
  if (!singleSeg) out[off++] = wd;
  for (const byte of fcsBytes) out[off++] = byte;
  out.set(raw.subarray(6), off);
  return out;
}

const SRC_SIZE_WRONG_ERR: CodecStepError = {
  message: 'Src size is incorrect',
  code: 'ZSTD_error_srcSize_wrong',
  errno: 72,
};

const ZSTD_DEFAULT_FLUSH: ZlibDefaultFlush = {
  flush: ZSTD_e_continue,
  finishFlush: ZSTD_e_end,
  fullFlush: ZSTD_e_flush,
};

export interface ZstdStreamConstructor {
  new (opts?: unknown): ZlibBase;
  prototype: ZlibBase;
}

export function createZstdClasses(deps: ZlibCodecDeps): {
  ZstdCompress: ZstdStreamConstructor;
  ZstdDecompress: ZstdStreamConstructor;
} {
  const {
    ZlibBase: ZlibBaseParent,
    WasmCodecHandle,
    asZlibOptions,
    parseNumericParams,
    validateDictionary,
    schedule,
    retain,
    processCallback,
    zlibOnError,
  } = deps;

  class ZstdHandle extends WasmCodecHandle<ZstdWasmExports> {
    #mode: number;
    #paramValues: Uint32Array;
    #paramPresent: Uint8Array;
    #pledgedSrcSize: number | undefined;
    #activePledge: number | undefined;
    #windowLogMax = 0;
    #rejectGarbageAfterEnd = false;
    #writeState: Uint32Array = new Uint32Array(2);
    #wasm: ZstdWasmExports | null = null;
    #ctx = 0;
    #frameStarted = false;
    #frameHasOutput = false;
    #awaitingHeader = false;
    #wlOverridden = false;
    #outQueue: Uint8Array | null = null;
    #outQueueOff = 0;
    #wasmHasMore = false;
    #consumedBytes = 0;
    #headerBuf = new Uint8Array(18);
    #headerLen = 0;
    #headerChecked = false;
    #decompressSawFrameEnd = false;
    #decompressInFrame = false;
    #trailingJunk = false;
    #poisoned = false;

    constructor(mode: number, maxParam: number) {
      super('zstd', ZSTD_e_continue, schedule, retain, zlibOnError);
      this.#mode = mode;
      this.#paramValues = new Uint32Array(maxParam + 1);
      this.#paramPresent = new Uint8Array(maxParam + 1);
    }

    init(
      parsed: ParsedNumericParams,
      pledgedSrcSize: unknown,
      rejectGarbageAfterEnd: boolean,
      writeState: Uint32Array,
      onWriteComplete: (handle: CompressionHandle) => void,
    ): void {
      this.#writeState = writeState;
      this.bindProcessCallback(onWriteComplete);
      this.#paramValues.set(parsed.values);
      this.#paramPresent.set(parsed.present);
      this.#rejectGarbageAfterEnd = rejectGarbageAfterEnd;

      if (pledgedSrcSize !== undefined) {
        if (typeof pledgedSrcSize !== 'number') {
          throw Object.assign(new TypeError('pledgedSrcSize must be a number'), {
            code: 'ERR_INVALID_ARG_TYPE',
          });
        }
        if (!Number.isSafeInteger(pledgedSrcSize)) {
          throw Object.assign(new RangeError('pledgedSrcSize must be a safe integer'), {
            code: 'ERR_OUT_OF_RANGE',
          });
        }
        if (pledgedSrcSize < 0) {
          throw Object.assign(new RangeError('pledgedSrcSize must be non-negative'), {
            code: 'ERR_OUT_OF_RANGE',
          });
        }
        // Normalize -0.
        this.#pledgedSrcSize = pledgedSrcSize + 0;
        this.#activePledge = this.#pledgedSrcSize;
      }

      for (let i = 0; i < parsed.present.length; i++) {
        if (parsed.present[i] === 0) continue;
        const signed = parsed.values[i] | 0;
        if (this.#mode === ZSTD_COMPRESS) {
          const verdict = checkZstdCParamValue(i, signed);
          if (verdict === 'invalid') throw zstdParamSetFailed();
          if (typeof verdict === 'number') throw zstdWasmLimit(`cparam ${i}`, verdict, signed);
        } else {
          const verdict = checkZstdDParamValue(i, signed);
          if (verdict === 'invalid') throw zstdParamSetFailed();
          if (typeof verdict === 'number') {
            throw zstdWasmLimit('ZSTD_d_windowLogMax', verdict, signed);
          }
          this.#windowLogMax = signed;
        }
      }
    }

    protected override peekWasm(): ZstdWasmExports | undefined {
      return sharedExports;
    }

    protected override getWasmSync(): ZstdWasmExports {
      return ensureZstdExportsSync();
    }

    protected override getWasmAsync(): Promise<ZstdWasmExports> {
      return ensureZstdExportsAsync();
    }

    #ensureCtx(wasm: ZstdWasmExports): number {
      if (this.#poisoned || faultedExports.has(wasm)) {
        this.#poisoned = true;
        throw zstdInitFailed('Zstd stream state was invalidated by a WebAssembly fault');
      }
      if (this.#ctx !== 0) {
        if (this.#wasm === wasm) return this.#ctx;
        ctxRegistry?.unregister(this);
        this.#ctx = 0;
        this.#wasm = null;
        this.#poisoned = true;
        throw zstdInitFailed('Zstd stream state was invalidated by a WebAssembly fault');
      }

      if (this.#mode === ZSTD_COMPRESS) {
        const cctx = wasm.ZSTD_createCStream() >>> 0;
        if (!cctx) throw zstdInitFailed();
        this.#wasm = wasm;
        this.#ctx = cctx;
        if (sharedExports === wasm) liveContexts++;
        ctxRegistry?.register(this, { wasm, mode: this.#mode, ctx: cctx }, this);
        for (let i = 0; i < this.#paramPresent.length; i++) {
          if (this.#paramPresent[i] === 0) continue;
          // Multithreading worker hints (400..402) are valid in Node's multithreaded build
          // and run single-threaded inside the browser Worker.
          if (i >= 400 && i <= 402) continue;
          let signed = this.#paramValues[i] | 0;
          // libzstd 1.5 added ZSTD_ps_disable=2; bundled 1.4 treats any non-zero as enabled.
          if (i === 160 && signed === 2) signed = 0;
          const res = wasm.ZSTD_CCtx_setParameter(cctx, i, signed);
          if (wasm.ZSTD_isError(res)) {
            this.destroyNativeState();
            throw zstdParamSetFailed();
          }
        }
        return cctx;
      }

      const dctx = wasm.ZSTD_createDStream() >>> 0;
      if (!dctx) throw zstdInitFailed();
      let initErr = false;
      try {
        initErr = wasm.ZSTD_isError(wasm.ZSTD_initDStream(dctx)) !== 0;
      } catch (err) {
        try {
          wasm.ZSTD_freeDStream(dctx);
        } catch {
          // Outer runStep catch invalidates the trapped module.
        }
        throw err;
      }
      if (initErr) {
        wasm.ZSTD_freeDStream(dctx);
        throw zstdInitFailed();
      }
      this.#wasm = wasm;
      this.#ctx = dctx;
      if (sharedExports === wasm) liveContexts++;
      ctxRegistry?.register(this, { wasm, mode: this.#mode, ctx: dctx }, this);
      return dctx;
    }

    protected override destroyNativeState(): void {
      const wasm = this.#wasm;
      const ctx = this.#ctx;
      this.#ctx = 0;
      this.#wasm = null;
      if (ctx !== 0 && wasm) {
        ctxRegistry?.unregister(this);
        if (!faultedExports.has(wasm)) {
          try {
            if (this.#mode === ZSTD_COMPRESS) {
              wasm.ZSTD_freeCStream(ctx);
            } else {
              wasm.ZSTD_freeDStream(ctx);
            }
            maybeReleaseZstd(wasm);
          } catch {
            invalidateZstdExports(wasm);
          }
        }
      }
      this.#frameStarted = false;
      this.#frameHasOutput = false;
      this.#awaitingHeader = false;
      this.#wlOverridden = false;
      this.#outQueue = null;
      this.#outQueueOff = 0;
      this.#wasmHasMore = false;
      this.#consumedBytes = 0;
      this.#headerLen = 0;
      this.#headerChecked = false;
      this.#decompressSawFrameEnd = false;
      this.#decompressInFrame = false;
      this.#trailingJunk = false;
    }

    #errorFromReturn(wasm: ZstdWasmExports, ret: number): CodecStepError {
      const errCode = -ret | 0;
      const code = ZSTD_ERROR_NAMES.get(errCode) ?? 'ZSTD_error_GENERIC';
      const message = readWasmCString(
        wasm.memory,
        wasm.ZSTD_getErrorName(ret) >>> 0,
        'Unspecified error code',
      );
      return { message, code, errno: errCode };
    }

    #contentSizeEnabled(): boolean {
      return this.#paramPresent[200] === 0 || (this.#paramValues[200] | 0) !== 0;
    }

    #restoreWindowLog(wasm: ZstdWasmExports, ctx: number): void {
      if (!this.#wlOverridden) return;
      this.#wlOverridden = false;
      const orig = this.#paramPresent[101] !== 0 ? this.#paramValues[101] | 0 : 0;
      const res = wasm.ZSTD_CCtx_setParameter(ctx, 101, orig);
      if (wasm.ZSTD_isError(res)) {
        this.destroyNativeState();
        throw zstdParamSetFailed();
      }
    }

    protected override runStep(
      wasm: ZstdWasmExports,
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
        return {
          message: 'Allocation error : not enough memory',
          code: 'ZSTD_error_memory_allocation',
          errno: 64,
        };
      }

      if (
        (faultedExports.has(wasm) || sharedExports !== wasm) &&
        !this.#poisoned &&
        this.#ctx === 0
      ) {
        wasm = ensureZstdExportsSync();
      }

      let posPtr = 0;
      let inPtr = 0;
      let outPtr = 0;
      let trapped = false;

      try {
        const ctx = this.#ensureCtx(wasm);

        if (this.#mode === ZSTD_COMPRESS) {
          let baseOutOff = outOff;
          let baseOutLen = outLen;
          if (this.#outQueue !== null) {
            const rem = this.#outQueue.byteLength - this.#outQueueOff;
            const take = Math.min(rem, baseOutLen);
            if (take > 0) {
              out.set(
                this.#outQueue.subarray(this.#outQueueOff, this.#outQueueOff + take),
                baseOutOff,
              );
              this.#outQueueOff += take;
              baseOutOff += take;
              baseOutLen -= take;
            }
            if (this.#outQueueOff >= this.#outQueue.byteLength) {
              this.#outQueue = null;
              this.#outQueueOff = 0;
            }
            if (baseOutLen === 0 || (inLen === 0 && !this.#wasmHasMore)) {
              this.#writeState[0] = baseOutLen;
              this.#writeState[1] = inLen;
              return undefined;
            }
          }

          if (this.#activePledge !== undefined) {
            if (this.#consumedBytes + inLen > this.#activePledge) {
              return { ...SRC_SIZE_WRONG_ERR };
            }
            if (flush === ZSTD_e_end && this.#consumedBytes + inLen !== this.#activePledge) {
              return { ...SRC_SIZE_WRONG_ERR };
            }
          }

          if (!this.#frameStarted) {
            // An empty non-end op on a fresh frame is a no-op for compressStream2 and
            // must not force #awaitingHeader for a later e_end-at-start.
            if (inLen === 0 && flush !== ZSTD_e_end) {
              this.#writeState[0] = baseOutLen;
              this.#writeState[1] = 0;
              return undefined;
            }
            this.#frameStarted = true;
            this.#consumedBytes = 0;
            if (this.#activePledge !== undefined && flush !== ZSTD_e_end) {
              this.#awaitingHeader = this.#contentSizeEnabled();
              const pwl = pledgedWindowLog(this.#activePledge);
              const userWl = this.#paramPresent[101] !== 0 ? this.#paramValues[101] | 0 : 0;
              const shouldShrink = userWl !== 0 ? pwl < userWl : pwl <= 19;
              if (shouldShrink && pwl <= MAX_WASM_WINDOWLOG) {
                const res = wasm.ZSTD_CCtx_setParameter(ctx, 101, pwl);
                if (wasm.ZSTD_isError(res)) {
                  this.destroyNativeState();
                  throw zstdParamSetFailed();
                }
                this.#wlOverridden = true;
              }
            }
          }

          const pledgeForHeader = this.#awaitingHeader ? this.#activePledge : undefined;
          const wasmOutLen = pledgeForHeader !== undefined ? Math.max(baseOutLen, 64) : baseOutLen;
          const allocIn = Math.max(inLen, 1);
          const allocOut = Math.max(wasmOutLen, 1);

          posPtr = wasm.malloc(8) >>> 0;
          inPtr = wasm.malloc(allocIn) >>> 0;
          outPtr = wasm.malloc(allocOut) >>> 0;
          if (!posPtr || !inPtr || !outPtr) {
            return {
              message: 'Allocation error : not enough memory',
              code: 'ZSTD_error_memory_allocation',
              errno: 64,
            };
          }

          if (inLen > 0) {
            new Uint8Array(wasm.memory.buffer).set(input.subarray(inOff, inOff + inLen), inPtr);
          }
          const dvBefore = new DataView(wasm.memory.buffer);
          dvBefore.setUint32(posPtr, 0, true);
          dvBefore.setUint32((posPtr + 4) >>> 0, 0, true);

          const ret = wasm.ZSTD_compressStream2_simpleArgs(
            ctx,
            outPtr,
            wasmOutLen,
            posPtr,
            inPtr,
            inLen,
            (posPtr + 4) >>> 0,
            flush,
          );
          if (wasm.ZSTD_isError(ret)) {
            return this.#errorFromReturn(wasm, ret);
          }

          const dvAfter = new DataView(wasm.memory.buffer);
          const dstPos = dvAfter.getUint32(posPtr, true);
          const srcPos = dvAfter.getUint32((posPtr + 4) >>> 0, true);
          this.#wasmHasMore =
            srcPos < inLen || (ret > 0 && (flush !== ZSTD_e_continue || dstPos === wasmOutLen));
          this.#consumedBytes += srcPos;

          let availOutAfter = baseOutLen;
          if (dstPos > 0) {
            this.#frameHasOutput = true;
            const rawView = new Uint8Array(wasm.memory.buffer).subarray(
              outPtr,
              (outPtr + dstPos) >>> 0,
            );
            let produced: Uint8Array = rawView;
            if (pledgeForHeader !== undefined) {
              this.#awaitingHeader = false;
              const rewritten = rewritePledgedHeader(rawView, pledgeForHeader);
              if (rewritten) produced = rewritten;
            }
            if (produced.byteLength > baseOutLen) {
              out.set(produced.subarray(0, baseOutLen), baseOutOff);
              availOutAfter = 0;
              // Copy since rawView aliases linear memory freed in finally.
              this.#outQueue = Uint8Array.from(produced.subarray(baseOutLen));
              this.#outQueueOff = 0;
            } else {
              out.set(produced, baseOutOff);
              availOutAfter = baseOutLen - produced.byteLength;
            }
          }

          const availInAfter = inLen - srcPos;
          this.#writeState[0] = availOutAfter;
          this.#writeState[1] = availInAfter;

          if (flush === ZSTD_e_end && ret === 0 && availInAfter === 0) {
            if (this.#activePledge !== undefined && this.#consumedBytes !== this.#activePledge) {
              return { ...SRC_SIZE_WRONG_ERR };
            }
            this.#frameStarted = false;
            this.#frameHasOutput = false;
            this.#awaitingHeader = false;
            this.#consumedBytes = 0;
            // Like ZSTD_compressStream2, pledge reverts to unknown after frame end until reset().
            this.#activePledge = undefined;
            this.#restoreWindowLog(wasm, ctx);
          }

          return undefined;
        }

        // --- Decompress -------------------------------------------------------
        const allocIn = Math.max(inLen, 1);
        const allocOut = Math.max(outLen, 1);
        posPtr = wasm.malloc(8) >>> 0;
        inPtr = wasm.malloc(allocIn) >>> 0;
        outPtr = wasm.malloc(allocOut) >>> 0;
        if (!posPtr || !inPtr || !outPtr) {
          return {
            message: 'Allocation error : not enough memory',
            code: 'ZSTD_error_memory_allocation',
            errno: 64,
          };
        }

        if (inLen > 0) {
          new Uint8Array(wasm.memory.buffer).set(input.subarray(inOff, inOff + inLen), inPtr);
        }
        const dvBefore = new DataView(wasm.memory.buffer);
        dvBefore.setUint32(posPtr, 0, true);
        dvBefore.setUint32((posPtr + 4) >>> 0, 0, true);

        let hitJunk = this.#trailingJunk;
        let curSrc = 0;
        let curDst = 0;
        const peek = new Uint8Array(4);

        while (!hitJunk && curDst < outLen) {
          if (curSrc < inLen && !this.#decompressInFrame && this.#decompressSawFrameEnd) {
            const take = Math.min(4 - this.#headerLen, inLen - curSrc);
            if (this.#headerLen > 0) peek.set(this.#headerBuf.subarray(0, this.#headerLen), 0);
            peek.set(input.subarray(inOff + curSrc, inOff + curSrc + take), this.#headerLen);
            const total = this.#headerLen + take;
            if (!isValidMagicPrefix(peek, total) || (total < 4 && flush === ZSTD_e_end)) {
              hitJunk = true;
              this.#trailingJunk = true;
              break;
            }
          }
          if (curSrc >= inLen && !this.#decompressInFrame) break;

          if (curSrc < inLen && !this.#headerChecked) {
            const freshFrameStart = this.#headerLen === 0;
            const toCopy = Math.min(inLen - curSrc, this.#headerBuf.length - this.#headerLen);
            if (toCopy > 0) {
              this.#headerBuf.set(
                input.subarray(inOff + curSrc, inOff + curSrc + toCopy),
                this.#headerLen,
              );
              this.#headerLen += toCopy;
            }
            // Bundled zstd 1.4.4 buffers 1-3 byte bad first-frame prefixes and
            // would defer to EOF Z_BUF_ERROR; v24's zstd 1.5.7 rejects eagerly.
            if (
              !this.#decompressSawFrameEnd &&
              !isValidMagicPrefix(this.#headerBuf, Math.min(4, this.#headerLen))
            ) {
              return {
                message: 'Unknown frame descriptor',
                code: 'ZSTD_error_prefix_unknown',
                errno: 10,
              };
            }
            if (this.#windowLogMax > 0) {
              const winCheck = checkWindowLogMax(
                this.#headerBuf,
                this.#headerLen,
                this.#windowLogMax,
                outLen - curDst,
                freshFrameStart,
                input,
                inOff + curSrc,
                inLen - curSrc,
              );
              if (winCheck === 'ok') {
                this.#headerChecked = true;
              } else if (winCheck !== 'need_more') {
                return winCheck;
              }
            } else if (this.#headerLen >= 4) {
              this.#headerChecked = true;
            }
          }

          const ret = wasm.ZSTD_decompressStream_simpleArgs(
            ctx,
            outPtr,
            outLen,
            posPtr,
            inPtr,
            inLen,
            (posPtr + 4) >>> 0,
          );
          if (wasm.ZSTD_isError(ret)) {
            return this.#errorFromReturn(wasm, ret);
          }
          const dvNext = new DataView(wasm.memory.buffer);
          const nextDst = dvNext.getUint32(posPtr, true);
          const nextSrc = dvNext.getUint32((posPtr + 4) >>> 0, true);
          const progressed = nextDst > curDst || nextSrc > curSrc;
          const srcAdvanced = nextSrc > curSrc;
          curDst = nextDst;
          curSrc = nextSrc;
          if (ret === 0) {
            // End of frame (regular or skippable): reset header tracking for concatenated frames.
            this.#headerLen = 0;
            this.#headerChecked = false;
            this.#decompressSawFrameEnd = true;
            this.#decompressInFrame = false;
            if (!progressed) break;
            continue;
          }
          if (
            srcAdvanced &&
            (this.#headerChecked || this.#headerLen >= 4 || !this.#decompressSawFrameEnd)
          ) {
            this.#decompressInFrame = true;
          }
          if (!progressed || curSrc >= inLen) break;
        }

        if (
          flush === ZSTD_e_end &&
          !hitJunk &&
          curSrc >= inLen &&
          !this.#decompressInFrame &&
          this.#decompressSawFrameEnd &&
          this.#headerLen > 0
        ) {
          hitJunk = true;
          this.#trailingJunk = true;
        }

        if (hitJunk && this.#rejectGarbageAfterEnd) {
          const te = Object.assign(
            new TypeError('Trailing junk found after the end of the compressed stream'),
            { code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END' },
          );
          return {
            message: te.message,
            code: 'ERR_TRAILING_JUNK_AFTER_STREAM_END',
            errno: -1,
            original: te,
          };
        }

        if (curDst > 0) {
          out.set(
            new Uint8Array(wasm.memory.buffer).subarray(outPtr, (outPtr + curDst) >>> 0),
            outOff,
          );
        }

        const availOutAfter = outLen - curDst;
        const availInAfter = inLen - curSrc;
        this.#writeState[0] = availOutAfter;
        this.#writeState[1] = availInAfter;

        if (
          !hitJunk &&
          flush === ZSTD_e_end &&
          availInAfter === 0 &&
          availOutAfter > 0 &&
          (this.#decompressInFrame || !this.#decompressSawFrameEnd)
        ) {
          return {
            message: 'unexpected end of file',
            code: 'Z_BUF_ERROR',
            errno: -5,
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
          invalidateZstdExports(wasm);
          ctxRegistry?.unregister(this);
          this.#ctx = 0;
          this.#wasm = null;
        }
        this.destroyNativeState();
        this.#poisoned = true;
        throw coded ? err : zstdInitFailed(err instanceof Error ? err.message : String(err));
      } finally {
        if (!trapped && !faultedExports.has(wasm)) {
          try {
            if (outPtr) wasm.free(outPtr);
            if (inPtr) wasm.free(inPtr);
            if (posPtr) wasm.free(posPtr);
          } catch {
            invalidateZstdExports(wasm);
            ctxRegistry?.unregister(this);
            this.#ctx = 0;
            this.#wasm = null;
            this.#poisoned = true;
          }
        }
      }
    }

    override reset(): void {
      this.guardReset();
      if (this.#poisoned) throw zstdInitFailed();
      const incomplete =
        this.#mode === ZSTD_COMPRESS && (this.#frameHasOutput || this.#outQueue !== null);
      // Constructor params, windowLogMax and pledgedSrcSize persist on reset per Node v24.
      this.destroyNativeState();
      this.#activePledge = this.#pledgedSrcSize;
      if (incomplete) {
        const message =
          'Cannot reset a zstd stream with an incomplete frame; end the frame or discard the output produced so far';
        const owner = this.owner;
        if (owner) zlibOnError(owner, message, 60, 'ERR_ZLIB_INCOMPLETE_FRAME');
        else
          throw Object.assign(new Error(message), { errno: 60, code: 'ERR_ZLIB_INCOMPLETE_FRAME' });
      }
    }
  }

  class Zstd extends ZlibBaseParent {
    constructor(opts: unknown, mode: number, maxParam: number) {
      const options = asZlibOptions(opts);
      const parsed = parseNumericParams(options, maxParam, zstdInvalidParam, true);
      // The bundled zstd wasm exports no loadDictionary/refPrefix symbols.
      // Validate the option type and ignore valid dictionaries; compressed
      // output is a standard dict-free frame (decodable with or without a raw
      // dictionary), but decoding external dict-compressed frames requires a
      // wasm rebuild. See docs/guide/limits.md.
      validateDictionary(options?.dictionary);
      const handle = new ZstdHandle(mode, maxParam);
      const writeState = new Uint32Array(2);
      handle.init(
        parsed,
        options?.pledgedSrcSize,
        options?.rejectGarbageAfterEnd === true,
        writeState,
        processCallback,
      );
      super(options, mode, handle, ZSTD_DEFAULT_FLUSH, writeState);
    }
  }

  class ZstdCompress extends Zstd {
    constructor(opts?: unknown) {
      super(opts, ZSTD_COMPRESS, MAX_ZSTD_CPARAM);
    }
  }

  class ZstdDecompress extends Zstd {
    constructor(opts?: unknown) {
      super(opts, ZSTD_DECOMPRESS, MAX_ZSTD_DPARAM);
    }
  }

  Object.defineProperty(Zstd, 'name', { value: 'Zstd', configurable: true });
  Object.defineProperty(ZstdCompress, 'name', { value: 'ZstdCompress', configurable: true });
  Object.defineProperty(ZstdDecompress, 'name', { value: 'ZstdDecompress', configurable: true });

  return { ZstdCompress, ZstdDecompress };
}
