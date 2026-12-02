import { describe, expect, it } from 'vitest';
import {
  parseDynamicImportOptions,
  parseStaticImportAttributes,
  validateImportAttributes,
} from '../../src/import-attributes';

describe('ESM import attributes helpers', () => {
  it('parses static attribute object literals with quotes, escapes, comments, and trailing commas', () => {
    expect(parseStaticImportAttributes('{ type: "json" }')).toEqual({ type: 'json' });
    expect(
      parseStaticImportAttributes("{ 'type': 'json', /* note */ \"extra\": 'a\\nb', }"),
    ).toEqual({ type: 'json', extra: 'a\nb' });
    expect(() => parseStaticImportAttributes('{ type: "json", type: "json" }')).toThrow(
      SyntaxError,
    );
    expect(() => parseStaticImportAttributes('{ type: "\\u{110000}" }')).toThrow(SyntaxError);
  });

  it('validates dynamic import() options objects and attribute values', () => {
    expect(parseDynamicImportOptions(undefined)).toEqual({});
    expect(parseDynamicImportOptions({})).toEqual({});
    expect(parseDynamicImportOptions({ with: { type: 'json' } })).toEqual({ type: 'json' });
    expect(() => parseDynamicImportOptions(null)).toThrow(TypeError);
    expect(() => parseDynamicImportOptions({ with: 42 })).toThrow(TypeError);
    expect(() => parseDynamicImportOptions({ with: { type: 42 } })).toThrow(TypeError);
  });

  it('matches Node v24.23.0 attribute validation error codes', () => {
    expect(() =>
      validateImportAttributes('file:///a.json', 'json', { type: 'json' }),
    ).not.toThrow();
    expect(() =>
      validateImportAttributes('file:///a.json', 'json', { type: 'json', extra: '1' }),
    ).toThrow(expect.objectContaining({ code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' }));
    expect(() => validateImportAttributes('file:///a.mjs', 'module', { foo: 'bar' })).toThrow(
      expect.objectContaining({ code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' }),
    );
    expect(() =>
      validateImportAttributes('file:///a.json', 'json', { type: 'json', extra: '1' }, true),
    ).not.toThrow();
    expect(() =>
      validateImportAttributes('file:///a.mjs', 'module', { foo: 'bar' }, true),
    ).not.toThrow();
    expect(() => validateImportAttributes('file:///a.json', 'json', {})).toThrow(
      expect.objectContaining({ code: 'ERR_IMPORT_ATTRIBUTE_MISSING' }),
    );
    expect(() => validateImportAttributes('file:///a.json', 'json', { type: 'css' })).toThrow(
      expect.objectContaining({ code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED' }),
    );
    expect(() => validateImportAttributes('file:///a.mjs', 'module', { type: 'json' })).toThrow(
      expect.objectContaining({ code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE' }),
    );
  });
});
