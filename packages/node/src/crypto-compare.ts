import { fault } from './protocol';
import { resourceLimits } from './resource-policy';

const HostWasmModule = WebAssembly.Module;
const HostWasmInstance = WebAssembly.Instance;

// Minimal WebAssembly 1.0 MVP module exporting a fixed 1-page (64 KiB) linear
// memory ("m") and a branchless 32-byte constant-time compare function ("v").
// Equivalent WAT:
//   (module
//     (memory (export "m") 1 1)
//     (func (export "v") (result i32)
//       (local $acc i64)
//       (i64.xor (i64.load offset=0  (i32.const 0)) (i64.load offset=32 (i32.const 0)))
//       (i64.xor (i64.load offset=8  (i32.const 0)) (i64.load offset=40 (i32.const 0)))
//       i64.or
//       (i64.xor (i64.load offset=16 (i32.const 0)) (i64.load offset=48 (i32.const 0)))
//       i64.or
//       (i64.xor (i64.load offset=24 (i32.const 0)) (i64.load offset=56 (i32.const 0)))
//       i64.or
//       local.tee $acc
//       (i64.shr_u (local.get $acc) (i64.const 32))
//       i64.or
//       i32.wrap_i64))
// Returns 0 if and only if memory[0..31] equals memory[32..63].
const WASM_VERIFY_32 = new Uint8Array([
  // Magic "\0asm" + version 1
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  // Type section (1): () -> i32
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
  // Function section (3): func 0 -> type 0
  0x03, 0x02, 0x01, 0x00,
  // Memory section (5): min 1 page, max 1 page (cannot grow or detach)
  0x05, 0x04, 0x01, 0x01, 0x01, 0x01,
  // Export section (7): "m" -> memory 0, "v" -> func 0
  0x07, 0x09, 0x02, 0x01, 0x6d, 0x02, 0x00, 0x01, 0x76, 0x00, 0x00,
  // Code section (10): 1 body, 60 bytes
  0x0a, 0x3e, 0x01, 0x3c,
  // Locals: 1 x i64 (local 0 = acc)
  0x01, 0x01, 0x7e,
  // Lane 0: i64.load(0) ^ i64.load(32)
  0x41, 0x00, 0x29, 0x03, 0x00, 0x41, 0x00, 0x29, 0x03, 0x20, 0x85,
  // Lane 1: (i64.load(8) ^ i64.load(40)) | acc
  0x41, 0x00, 0x29, 0x03, 0x08, 0x41, 0x00, 0x29, 0x03, 0x28, 0x85, 0x84,
  // Lane 2: (i64.load(16) ^ i64.load(48)) | acc
  0x41, 0x00, 0x29, 0x03, 0x10, 0x41, 0x00, 0x29, 0x03, 0x30, 0x85, 0x84,
  // Lane 3: (i64.load(24) ^ i64.load(56)) | acc
  0x41, 0x00, 0x29, 0x03, 0x18, 0x41, 0x00, 0x29, 0x03, 0x38, 0x85, 0x84,
  // Fold 64-bit accumulator into 32-bit mask: i32.wrap_i64(acc | (acc >>> 32))
  0x22, 0x00, 0x20, 0x00, 0x42, 0x20, 0x88, 0x84, 0xa7,
  // end
  0x0b,
]);

interface CryptoVerifier {
  scratch: Uint8Array;
  verify32: () => number;
}

let verifier: CryptoVerifier | undefined;

function getVerifier(): CryptoVerifier {
  if (verifier) return verifier;
  const instance = new HostWasmInstance(new HostWasmModule(WASM_VERIFY_32));
  const memory = instance.exports.m as WebAssembly.Memory;
  const verify32 = instance.exports.v as () => number;
  verifier = {
    scratch: new Uint8Array(memory.buffer, 0, 64),
    verify32,
  };
  return verifier;
}

function bytes(value: unknown): Uint8Array {
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  if (
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer)
  )
    return new Uint8Array(value);
  throw Object.assign(new TypeError('Expected an ArrayBuffer or binary view'), {
    code: 'ERR_INVALID_ARG_TYPE',
  });
}

export function timingSafeEqual(a: unknown, b: unknown): boolean {
  const left = bytes(a);
  const right = bytes(b);
  if (left.length !== right.length)
    throw Object.assign(new RangeError('Input buffers must have the same byte length'), {
      code: 'ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH',
    });
  const limit = resourceLimits().child.comparisonBytes;
  if (left.length > limit)
    throw fault('E2BIG', `Comparison exceeds ${limit} byte limit`, {
      limit,
      actual: left.length,
    });
  const { scratch, verify32 } = getVerifier();
  let difference = 0;
  try {
    // Every 32-byte block invokes the branchless WASM constant-time primitive.
    // No branch or address depends on matching bytes, and a short tail is zero padded.
    for (let offset = 0; offset < left.length; offset += 32) {
      scratch.fill(0);
      scratch.set(left.subarray(offset, offset + 32), 0);
      scratch.set(right.subarray(offset, offset + 32), 32);
      difference |= verify32();
    }
    return difference === 0;
  } finally {
    scratch.fill(0);
  }
}
