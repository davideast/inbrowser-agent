import { createZlib } from '../zlib';

export interface ZlibBuiltinDeps {
  retain: () => () => void;
  setImmediate: (callback: () => void) => unknown;
}

export function createZlibBuiltin({ retain, setImmediate }: ZlibBuiltinDeps) {
  return createZlib(setImmediate, retain);
}
