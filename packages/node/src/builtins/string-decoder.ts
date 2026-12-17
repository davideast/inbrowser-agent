import type stringDecoderType from 'internal/nodelib/string_decoder';
import { nodeError } from '../node-errors';
import { preserveFunctionNames } from '../node-internal/util';

let cachedStringDecoder: typeof stringDecoderType | undefined;

export function createStringDecoderBuiltin() {
  if (!cachedStringDecoder) {
    const stringDecoder = require('internal/nodelib/string_decoder') as typeof stringDecoderType;
    preserveFunctionNames([[stringDecoder.StringDecoder, 'StringDecoder']]);
    const proto = stringDecoder.StringDecoder.prototype as {
      write: (this: unknown, buf: unknown) => string;
    };
    const origWrite = proto.write;
    proto.write = function write(this: unknown, buf: unknown): string {
      if (!this || typeof this !== 'object' || this === proto || !('encoding' in this)) {
        throw nodeError(
          TypeError,
          'ERR_INVALID_THIS',
          'Value of "this" must be of type StringDecoder',
        );
      }
      return Reflect.apply(origWrite, this, [buf]) as string;
    };
    cachedStringDecoder = stringDecoder;
  }
  return cachedStringDecoder;
}
