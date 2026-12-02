import { describe, expect, it } from 'vitest';
import { fileURLToPathBuffer } from '../../src/file-url';
import { convertProcessSignalToExitCode, getCallSites } from '../../src/util-v24';

describe('Node v24.23.0 url & util exports', () => {
  it('decodes raw percent-encoded bytes in fileURLToPathBuffer', () => {
    expect(fileURLToPathBuffer.length).toBe(1);
    expect([...fileURLToPathBuffer('file:///a/%80%ff%2fb')]).toEqual([
      47, 97, 47, 0x80, 0xff, 0x2f, 98,
    ]);
    expect([...fileURLToPathBuffer('file:///a/%ZZ%2')]).toEqual([47, 97, 47, 37, 90, 90, 37, 50]);
    expect(fileURLToPathBuffer('file://localhost/tmp/x').toString('utf8')).toBe('/tmp/x');
    expect(() => fileURLToPathBuffer('https://example.com/a')).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_URL_SCHEME' }),
    );
    expect(() => fileURLToPathBuffer('file://example.com/a')).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_FILE_URL_HOST' }),
    );
    expect(() => fileURLToPathBuffer('not-a-url')).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_URL' }),
    );
  });

  it('converts POSIX signal names to 128 + signo exit codes', () => {
    expect(convertProcessSignalToExitCode.length).toBe(1);
    expect(convertProcessSignalToExitCode('SIGINT')).toBe(130);
    expect(convertProcessSignalToExitCode('SIGTERM')).toBe(143);
    expect(convertProcessSignalToExitCode('SIGKILL')).toBe(137);
    expect(() => convertProcessSignalToExitCode('SIGNOPE')).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
    expect(() => convertProcessSignalToExitCode(15)).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_VALUE' }),
    );
  });

  it('captures null-prototype call sites with Node v24 validation', () => {
    expect(getCallSites.length).toBe(0);
    function sampleFrame() {
      return getCallSites(2);
    }
    const sites = sampleFrame();
    expect(sites.length).toBe(2);
    expect(Object.getPrototypeOf(sites[0])).toBeNull();
    expect(sites[0].functionName).toBe('sampleFrame');
    expect(Object.keys(sites[0])).toEqual([
      'functionName',
      'scriptId',
      'scriptName',
      'lineNumber',
      'columnNumber',
      'column',
    ]);
    expect(() => getCallSites(0)).toThrow(expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }));
    expect(() => getCallSites(201)).toThrow(expect.objectContaining({ code: 'ERR_OUT_OF_RANGE' }));
    expect(() => getCallSites(null)).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
    expect(() => getCallSites({ sourceMap: 'no' })).toThrow(
      expect.objectContaining({ code: 'ERR_INVALID_ARG_TYPE' }),
    );
  });
});
