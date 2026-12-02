import type assertType from 'internal/nodelib/assert';
import type assertStrictType from 'internal/nodelib/assert/strict';
import type * as inspectModType from 'internal/nodelib/util/inspect';
import { registerErrorInspect } from '../node-internal/errors';

export function createAssertBuiltins() {
  const { format, inspect } = require('internal/nodelib/util/inspect') as typeof inspectModType;
  registerErrorInspect(inspect, format);
  const assert = require('internal/nodelib/assert') as typeof assertType;
  const assertStrict = require('internal/nodelib/assert/strict') as typeof assertStrictType;
  return {
    assert,
    'assert/strict': assertStrict,
  };
}
