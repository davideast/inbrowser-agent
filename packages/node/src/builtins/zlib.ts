import { createGzip } from '../gzip';
import { createUnzipClass } from '../unzip';
import { createZlib } from '../zlib';

export interface ZlibBuiltinDeps {
  retain: () => () => void;
  setImmediate: (callback: () => void) => unknown;
  unzipBytes: number;
}

export function createZlibBuiltin({ retain, setImmediate, unzipBytes }: ZlibBuiltinDeps) {
  // Object.assign keeps the non-enumerable legacy constant aliases. Unzip
  // (minizlib's bounded decoder) and the gzip callback (CompressionStream,
  // bounded by install.gzipBytes and timers.gzipMs) keep their own
  // implementations and resource bounds.
  const zlibExports = createZlib(setImmediate, retain);
  const ZlibUnzip = zlibExports.Unzip;
  const BoundedUnzip = createUnzipClass(retain, unzipBytes);
  Object.defineProperty(BoundedUnzip, Symbol.hasInstance, {
    value: (instance: unknown): boolean =>
      Function.prototype[Symbol.hasInstance].call(BoundedUnzip, instance) ||
      (typeof ZlibUnzip === 'function' && instance instanceof ZlibUnzip),
  });
  return Object.assign(zlibExports, {
    Unzip: BoundedUnzip,
    gzip: createGzip(retain),
  });
}
