import type pathPosixType from 'internal/nodelib/path';
import { setGuestProcess } from '../node-internal/process-ref';
import { preserveFunctionNames } from '../node-internal/util';

let cachedPathPosix: typeof pathPosixType | undefined;

export function createPathBuiltins(process: { env: Record<string, unknown>; cwd: () => string }) {
  setGuestProcess(process);
  if (!cachedPathPosix) {
    const pathPosix = require('internal/nodelib/path') as typeof pathPosixType;
    for (const impl of [pathPosix, pathPosix.win32]) {
      preserveFunctionNames([
        [impl.resolve, 'resolve'],
        [impl.normalize, 'normalize'],
        [impl.isAbsolute, 'isAbsolute'],
        [impl.join, 'join'],
        [impl.relative, 'relative'],
        [impl.toNamespacedPath, 'toNamespacedPath'],
        [impl.dirname, 'dirname'],
        [impl.basename, 'basename'],
        [impl.extname, 'extname'],
        [impl.format, 'bound _format'],
        [impl.parse, 'parse'],
        [impl.matchesGlob, 'matchesGlob'],
      ]);
    }
    cachedPathPosix = pathPosix;
  }
  return {
    path: cachedPathPosix,
    'path/posix': cachedPathPosix,
    'path/win32': cachedPathPosix.win32,
  };
}
