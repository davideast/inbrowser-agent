import { createZlib } from '../zlib';

export interface ZlibBuiltinDeps {
  retain: () => () => void;
  setImmediate: (callback: () => void) => unknown;
  maxLength?: number;
  process?: object;
}

export function createZlibBuiltin({ retain, setImmediate, maxLength, process }: ZlibBuiltinDeps) {
  return createZlib(setImmediate, retain, { maxLength, process });
}
