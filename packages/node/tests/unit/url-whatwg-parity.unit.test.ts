import { describe, expect, it } from 'vitest';
import { fileURLToPath, pathToFileURL } from '../../src/file-url';
import { idnaToASCII } from '../../src/url-domain';
import { urlToHttpOptions } from '../../src/url-http-options';

describe('url / file-url / http-options edge parity', () => {
  it('encodes tilde and supports windows drive and UNC pathToFileURL + bad hostname rejection', () => {
    expect(pathToFileURL('/a~b').href).toBe('file:///a%7Eb');
    expect(pathToFileURL('C:\\foo\\bar', '/', { windows: true }).href).toBe('file:///C:/foo/bar');
    expect(pathToFileURL('\\\\nas\\share\\f.txt', '/', { windows: true }).href).toBe(
      'file://nas/share/f.txt',
    );
    expect(() => pathToFileURL('\\\\bad host\\share\\f', '/', { windows: true })).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_URL' }),
    );
    expect(() => pathToFileURL('\\\\host', '/', { windows: true })).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
  });

  it('attaches URL input on invalid encoded-slash file paths', () => {
    try {
      fileURLToPath('file:///a%2Fb');
      throw new Error('should throw');
    } catch (err) {
      const e = err as { code?: string; input?: URL };
      expect(e.code).toBe('ERR_INVALID_FILE_URL_PATH');
      expect(e.input).toBeInstanceOf(URL);
      expect(e.input?.href).toBe('file:///a%2Fb');
    }
    expect(fileURLToPath('file:///C:/foo%20bar', { windows: true })).toBe('C:\\foo bar');
  });

  it('rejects non-object inputs to urlToHttpOptions and maps non-ASCII labels in idnaToASCII', () => {
    expect(() =>
      urlToHttpOptions('http://localhost' as unknown as Record<string, unknown>),
    ).toThrow(expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }));
    expect(idnaToASCII('127.1')).toBe('127.1');
    expect(idnaToASCII('\u00df.example')).toBe('xn--zca.example');
    expect(idnaToASCII('\u00df.\u200d')).toBe('');
  });
});
