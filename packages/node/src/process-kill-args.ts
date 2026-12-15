import { invalidArgType, nodeError } from './node-errors';
import { OS_SIGNALS } from './node-internal/uv-errmap';

const VALID_SIGNAL_NUMBERS = new Set<number>([0, ...Object.values(OS_SIGNALS)]);
const ERRNO_EINVAL = -22;

/** Validates and converts `process.kill(pid, ...)` targets per Node 24 semantics. */
export function parseKillPid(rawPid: unknown): number {
  if (typeof rawPid === 'number') {
    if (Number.isFinite(rawPid) && rawPid === (rawPid | 0)) return rawPid | 0;
    throw invalidArgType('pid', 'number', rawPid);
  }
  if (typeof rawPid === 'string') {
    const trimmed = rawPid.trim();
    if (trimmed === '') return 0;
    const num = Number(trimmed);
    if (Number.isFinite(num) && num === (num | 0)) return num | 0;
    throw invalidArgType('pid', 'number', rawPid);
  }
  throw invalidArgType('pid', 'number', rawPid);
}

/** Validates and resolves `process.kill(..., signal)` names and numbers per Node 24 semantics. */
export function parseKillSignal(rawSignal: unknown): number {
  if (rawSignal === undefined) return OS_SIGNALS.SIGTERM;
  if (typeof rawSignal === 'number') {
    if (VALID_SIGNAL_NUMBERS.has(rawSignal)) return rawSignal;
    throw Object.assign(new Error('kill EINVAL'), {
      errno: ERRNO_EINVAL,
      code: 'EINVAL',
      syscall: 'kill',
    });
  }
  if (typeof rawSignal === 'string' && Object.hasOwn(OS_SIGNALS, rawSignal)) {
    return OS_SIGNALS[rawSignal];
  }
  throw nodeError(TypeError, 'ERR_UNKNOWN_SIGNAL', `Unknown signal: ${String(rawSignal)}`);
}
