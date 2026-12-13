// Browser-safe `buffer` bridge for upstream Node `lib/` modules.
// Routes through installBufferOutputEncodings() so `hexSlice`, `toString`,
// base64url/`isEncoding`, and invalid-UTF-8 replacement match Node v24.23.0.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { Buffer as BaseBuffer } from 'buffer';
import { getGuestBuffer, installBufferOutputEncodings } from '../buffer-encoding';
import { kIsEncodingSymbol } from './util';

installBufferOutputEncodings();

const Buffer = getGuestBuffer();
Reflect.set(BaseBuffer, kIsEncodingSymbol, Buffer.isEncoding);
Reflect.set(Buffer, kIsEncodingSymbol, Buffer.isEncoding);

const isBuffer = Buffer.isBuffer;

export { Buffer, isBuffer };
