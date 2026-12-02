// Browser-safe `internal/options` bridge exposing `getOptionValue` for
// upstream Node.js v24.23.0 `lib/internal/util/parse_args/parse_args.js`.
// Retained/adapted under the Node.js MIT license (vendor/node-v24.23.0/LICENSE).

import { activeProcess } from './process-ref';

export function getOptionValue(optionName: string): unknown {
  if (optionName === '--eval') {
    const execArgv = activeProcess().execArgv ?? [];
    for (let i = 0; i < execArgv.length; i++) {
      const arg = execArgv[i];
      if (arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print') {
        const next = execArgv[i + 1];
        return typeof next === 'string' ? next : '1';
      }
      if (arg.startsWith('--eval=')) {
        return arg.slice('--eval='.length);
      }
      if (arg.startsWith('--print=')) {
        return arg.slice('--print='.length);
      }
    }
    return '';
  }
  return undefined;
}
