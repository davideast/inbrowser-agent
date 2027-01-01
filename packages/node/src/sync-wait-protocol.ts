export type SupportedSignal = 'SIGTERM' | 'SIGINT' | 'SIGKILL';
export type ExitSignal = SupportedSignal | 'SIGPIPE' | 'SIGABRT' | (string & {}) | null;

export const SYNC_HEADER_BYTES = 64;
export const SYNC_MIN_SAB_BYTES = SYNC_HEADER_BYTES + 1024;
export const SYNC_DEFAULT_PAYLOAD_BYTES = 256 * 1024;

export const SYNC_CTRL_OP = 0;
export const SYNC_CTRL_LEN_OR_PID = 1;
export const SYNC_CTRL_HAS_STATUS = 2;
export const SYNC_CTRL_STATUS = 3;
export const SYNC_CTRL_SIGNAL = 4;
export const SYNC_CTRL_ERR_KIND = 5;
export const SYNC_CTRL_ERR_LEN = 6;
export const SYNC_CTRL_ACK = 8;

export const SYNC_OP_IDLE = 0;
export const SYNC_OP_PIPE_STDOUT = 1;
export const SYNC_OP_PIPE_STDERR = 2;
export const SYNC_OP_INHERIT_STDOUT = 3;
export const SYNC_OP_INHERIT_STDERR = 4;
export const SYNC_OP_DONE = 7;

export const SYNC_ERR_NONE = 0;
export const SYNC_ERR_TIMEOUT = 1;
export const SYNC_ERR_MAXBUFFER = 2;
export const SYNC_ERR_FAULT = 3;
export const SYNC_ERR_OUTPUT_LIMIT = 4;

export const MAX_SPAWN_TIMEOUT = 0x7fffffff;
export const clampTimeout = (value: number): number =>
  value > MAX_SPAWN_TIMEOUT ? MAX_SPAWN_TIMEOUT : value;

export const SIGNAL_FROM_CODE: Record<number, ExitSignal> = {
  0: null,
  1: 'SIGTERM',
  2: 'SIGINT',
  3: 'SIGKILL',
  4: 'SIGPIPE',
  5: 'SIGABRT',
};

export const CODE_FROM_SIGNAL: Record<string, number> = {
  SIGTERM: 1,
  SIGINT: 2,
  SIGKILL: 3,
  SIGPIPE: 4,
  SIGABRT: 5,
};
