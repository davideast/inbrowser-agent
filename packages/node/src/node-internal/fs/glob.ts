// Browser-safe `internal/fs/glob` bridge exposing `matchGlobPattern` for
// upstream Node.js v24.23.0 `lib/path.js` (`path.matchesGlob`).
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { minimatch } from '../deps/minimatch/index';
import { codes } from '../errors';
import { isMacOS, isWindows } from '../util';

export function matchGlobPattern(
  filePath: unknown,
  pattern: unknown,
  windows: boolean = isWindows,
): boolean {
  if (typeof filePath !== 'string') {
    throw new codes.ERR_INVALID_ARG_TYPE('path', 'string', filePath);
  }
  if (typeof pattern !== 'string') {
    throw new codes.ERR_INVALID_ARG_TYPE('pattern', 'string', pattern);
  }
  return minimatch(filePath, pattern, {
    nocase: isMacOS || isWindows,
    windowsPathsNoEscape: true,
    nonegate: true,
    nocomment: true,
    optimizationLevel: 2,
    platform: windows ? 'win32' : 'posix',
    nocaseMagicOnly: true,
  });
}
