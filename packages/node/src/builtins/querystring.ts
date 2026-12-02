import type querystringType from 'internal/nodelib/querystring';
import { preserveFunctionNames } from '../node-internal/util';

let cachedQuerystring: typeof querystringType | undefined;

export function createQuerystringBuiltin() {
  if (!cachedQuerystring) {
    const querystring = require('internal/nodelib/querystring') as typeof querystringType;
    preserveFunctionNames([
      [querystring.unescapeBuffer, 'unescapeBuffer'],
      [querystring.unescape, 'qsUnescape'],
      [querystring.escape, 'qsEscape'],
      [querystring.stringify, 'stringify'],
      [querystring.parse, 'parse'],
    ]);
    cachedQuerystring = querystring;
  }
  return cachedQuerystring;
}
