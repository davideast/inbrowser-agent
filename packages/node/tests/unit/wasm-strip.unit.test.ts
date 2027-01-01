import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without type declarations
import { STRIPPABLE_WASM_CUSTOM_SECTIONS, stripWasmCustomSections } from '../../scripts/build.mjs';

const req = createRequire(import.meta.url);
const encoder = new TextEncoder();

function encodeLebU32(value: number): number[] {
  const out: number[] = [];
  let remaining = value >>> 0;
  do {
    let byte = remaining & 0x7f;
    remaining >>>= 7;
    if (remaining !== 0) byte |= 0x80;
    out.push(byte);
  } while (remaining !== 0);
  return out;
}

function makeCustomSection(name: string | Uint8Array, payload: Uint8Array): Uint8Array {
  const nameBytes = typeof name === 'string' ? encoder.encode(name) : name;
  const nameLen = encodeLebU32(nameBytes.length);
  const bodyLen = nameLen.length + nameBytes.length + payload.length;
  const secLen = encodeLebU32(bodyLen);
  const out = new Uint8Array(1 + secLen.length + bodyLen);
  let pos = 0;
  out[pos++] = 0;
  out.set(secLen, pos);
  pos += secLen.length;
  out.set(nameLen, pos);
  pos += nameLen.length;
  out.set(nameBytes, pos);
  pos += nameBytes.length;
  out.set(payload, pos);
  return out;
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

// Valid WebAssembly 1.0 module: (module (func (export "add") (param i32 i32) (result i32) local.get 0 local.get 1 i32.add))
const ADD_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01,
  0x7f, 0x03, 0x02, 0x01, 0x00, 0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x0a, 0x09,
  0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

describe('stripWasmCustomSections', () => {
  it('strips allowlisted metadata sections while preserving non-allowlisted custom and semantic sections', async () => {
    expect([...STRIPPABLE_WASM_CUSTOM_SECTIONS].sort()).toEqual(['name', 'producers']);

    const nameSec = makeCustomSection('name', new Uint8Array([1, 2, 3, 4]));
    const keepSec = makeCustomSection('go:buildid', encoder.encode('abc-123'));
    const prodSec = makeCustomSection('producers', new Uint8Array([9, 8, 7]));
    const withCustom = concatBytes([ADD_WASM, nameSec, keepSec, prodSec]);

    const stripped: Uint8Array<ArrayBuffer> = stripWasmCustomSections(withCustom);
    expect(stripped).toEqual(concatBytes([ADD_WASM, keepSec]));

    const mod = await WebAssembly.compile(stripped);
    expect(WebAssembly.Module.customSections(mod, 'name')).toHaveLength(0);
    expect(WebAssembly.Module.customSections(mod, 'producers')).toHaveLength(0);
    const preserved = WebAssembly.Module.customSections(mod, 'go:buildid');
    expect(preserved).toHaveLength(1);
    expect(new TextDecoder().decode(preserved[0])).toBe('abc-123');

    const inst = await WebAssembly.instantiate(mod);
    const add = inst.exports.add as (a: number, b: number) => number;
    expect(add(20, 22)).toBe(42);
  });

  it('returns the original Uint8Array unchanged when no allowlisted sections are present', () => {
    const out: Uint8Array = stripWasmCustomSections(ADD_WASM);
    expect(out).toBe(ADD_WASM);
  });

  it('rejects malformed headers, truncated sections, LEB128 overflows, invalid UTF-8 names, and invalid modules', () => {
    expect(() => stripWasmCustomSections(new Uint8Array([0, 0x61, 0x73]))).toThrow(/shorter/i);
    expect(() =>
      stripWasmCustomSections(new Uint8Array([0x01, 0x61, 0x73, 0x6d, 1, 0, 0, 0])),
    ).toThrow(/magic/i);
    expect(() =>
      stripWasmCustomSections(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 2, 0, 0, 0])),
    ).toThrow(/magic|version/i);
    // Truncated LEB128 section length
    expect(() =>
      stripWasmCustomSections(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x00, 0x80])),
    ).toThrow(/truncated/i);
    // Section declares 10 bytes with only 2 remaining
    expect(() =>
      stripWasmCustomSections(
        new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x00, 0x0a, 0x01, 0x61]),
      ),
    ).toThrow(/truncated/i);
    // Custom section name length exceeds section size
    expect(() =>
      stripWasmCustomSections(
        new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x00, 0x02, 0x05, 0x61]),
      ),
    ).toThrow(/truncated/i);
    // 5-byte LEB128 uint32 overflow (high nibble non-zero)
    expect(() =>
      stripWasmCustomSections(
        new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 0x00, 0x80, 0x80, 0x80, 0x80, 0x10]),
      ),
    ).toThrow(/overflow/i);
    // Invalid UTF-8 in custom section name
    const badUtf8 = concatBytes([
      ADD_WASM,
      makeCustomSection(new Uint8Array([0xff, 0xfe]), new Uint8Array(0)),
    ]);
    expect(() => stripWasmCustomSections(badUtf8)).toThrow();
    // Invalid semantic section id 99 -> fails WebAssembly.validate
    expect(() =>
      stripWasmCustomSections(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 99, 0])),
    ).toThrow(/validation/i);
  });

  it('strips name/producers from bundled wasm sidecars while preserving exports/imports', async () => {
    const brotliRaw = readFileSync(req.resolve('wasm-brotli/wasm_brotli_browser_bg.wasm'));
    const brotliStripped: Uint8Array<ArrayBuffer> = stripWasmCustomSections(brotliRaw);
    expect(brotliRaw.byteLength - brotliStripped.byteLength).toBe(141_023);

    const [origMod, strippedMod] = await Promise.all([
      WebAssembly.compile(brotliRaw),
      WebAssembly.compile(brotliStripped),
    ]);
    expect(WebAssembly.Module.customSections(origMod, 'name')).toHaveLength(1);
    expect(WebAssembly.Module.customSections(origMod, 'producers')).toHaveLength(1);
    expect(WebAssembly.Module.customSections(strippedMod, 'name')).toHaveLength(0);
    expect(WebAssembly.Module.customSections(strippedMod, 'producers')).toHaveLength(0);
    expect(WebAssembly.Module.exports(strippedMod)).toEqual(WebAssembly.Module.exports(origMod));
    expect(WebAssembly.Module.imports(strippedMod)).toEqual(WebAssembly.Module.imports(origMod));

    const sqliteRaw = readFileSync(req.resolve('node-sqlite3-wasm/dist/node-sqlite3-wasm.wasm'));
    expect(stripWasmCustomSections(sqliteRaw)).toBe(sqliteRaw);
    const producersSec = makeCustomSection('producers', encoder.encode('\x01\x04tool\x01\x01x'));
    const sqliteTagged = concatBytes([sqliteRaw, producersSec]);
    const sqliteStripped: Uint8Array<ArrayBuffer> = stripWasmCustomSections(sqliteTagged);
    expect(sqliteTagged.byteLength - sqliteStripped.byteLength).toBe(producersSec.byteLength);
    const [sqOrig, sqStripped] = await Promise.all([
      WebAssembly.compile(sqliteTagged as Uint8Array<ArrayBuffer>),
      WebAssembly.compile(sqliteStripped),
    ]);
    expect(WebAssembly.Module.customSections(sqOrig, 'producers')).toHaveLength(1);
    expect(WebAssembly.Module.customSections(sqStripped, 'producers')).toHaveLength(0);
    expect(WebAssembly.Module.exports(sqStripped)).toEqual(WebAssembly.Module.exports(sqOrig));
    expect(WebAssembly.Module.imports(sqStripped)).toEqual(WebAssembly.Module.imports(sqOrig));

    const zstdBundle = readFileSync(req.resolve('@oneidentity/zstd-js/wasm/index.js'), 'utf8');
    const zstdMatch = /data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/.exec(zstdBundle);
    expect(zstdMatch?.[1]).toBeTruthy();
    const zstdRaw = Buffer.from(zstdMatch![1], 'base64');
    expect(stripWasmCustomSections(zstdRaw)).toBe(zstdRaw);
  });
});
