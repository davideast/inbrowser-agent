import { describe, expect, it } from 'vitest';
import { contextCompilerWasmLocation } from '../../src/asset-location';

describe('contextCompilerWasmLocation', () => {
  const httpBase = 'http://127.0.0.1:4720/app/index.html';
  const httpsBase = 'https://app.example.com/nested/page.html';

  it('returns undefined when omitted', () => {
    expect(contextCompilerWasmLocation(undefined, httpBase)).toBeUndefined();
  });

  it('resolves relative and same-origin http/https URLs', () => {
    expect(contextCompilerWasmLocation('/wasm/esbuild.wasm', httpBase)).toBe(
      'http://127.0.0.1:4720/wasm/esbuild.wasm',
    );
    expect(contextCompilerWasmLocation('./esbuild.wasm', httpsBase)).toBe(
      'https://app.example.com/nested/esbuild.wasm',
    );
    expect(contextCompilerWasmLocation('http://127.0.0.1:4720/custom.wasm?v=1', httpBase)).toBe(
      'http://127.0.0.1:4720/custom.wasm?v=1',
    );
  });

  it('allows cross-origin https: URLs for external sidecar hosting', () => {
    expect(
      contextCompilerWasmLocation('https://cdn.example.com/esbuild-wasm/esbuild.wasm', httpBase),
    ).toBe('https://cdn.example.com/esbuild-wasm/esbuild.wasm');
  });

  it('rejects empty, non-string, credentialed, non-http(s), and cross-origin http: URLs with EINVAL', () => {
    const invalid: unknown[] = [
      '',
      '   ',
      123,
      null,
      {},
      'http://other.example.com/esbuild.wasm',
      'http://127.0.0.1:4721/esbuild.wasm',
      'https://user:pass@cdn.example.com/esbuild.wasm',
      'javascript:alert(1)',
      'data:application/wasm;base64,AGFzbQE=',
      'file:///tmp/esbuild.wasm',
      'blob:https://app.example.com/1234',
    ];
    for (const candidate of invalid) {
      let caught: unknown;
      try {
        contextCompilerWasmLocation(candidate, httpBase);
      } catch (error) {
        caught = error;
      }
      expect((caught as { code?: string })?.code).toBe('EINVAL');
    }
  });
});
