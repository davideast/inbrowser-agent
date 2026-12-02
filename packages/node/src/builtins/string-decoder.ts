import type stringDecoderType from 'internal/nodelib/string_decoder';
import { preserveFunctionNames } from '../node-internal/util';

let cachedStringDecoder: typeof stringDecoderType | undefined;

export function createStringDecoderBuiltin() {
  if (!cachedStringDecoder) {
    const stringDecoder = require('internal/nodelib/string_decoder') as typeof stringDecoderType;
    preserveFunctionNames([[stringDecoder.StringDecoder, 'StringDecoder']]);
    cachedStringDecoder = stringDecoder;
  }
  return cachedStringDecoder;
}
