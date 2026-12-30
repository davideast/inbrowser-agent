import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import path from 'path-browserify';
import { Readable } from 'readable-stream/lib/stream.js';
import { getLoadedDiagnosticsChannel } from './builtins/diagnostics-channel';
import { captured } from './context-hook';
import { nodeOptionTokens, parseExecArgv } from './exec-argv';
import { fileURLToPath } from './file-url';
import { determineSpecificType, invalidArgType, nodeError, validateInteger } from './node-errors';
import { VERSION, fault, record } from './protocol';
import { resourceLimits as runtimePolicyLimits } from './resource-policy';
import { CLONE_ERROR_CTORS, isCloneableError } from './thread-clone';
import {
  createThreadMessageChannel,
  createThreadPort,
  ensureLivenessChannel,
  markThreadDead,
  prepareThreadTransfer,
  setThreadPortConstructor,
  setThreadPortWarn,
  wrapReceivedThreadPorts,
} from './thread-port';
import { offerUncaught } from './uncaught-hook';
import {
  NativeMessageChannel,
  createScopedBroadcastChannel,
  ensureChannelPrototypes,
  installGlobalMessageEvent,
  installStructuredCloneMarks,
  isMarkedAsUntransferable,
  isMovedThreadPort,
  isNativeMessagePort,
  isThreadPort,
  markAsUncloneable,
  markAsUntransferable,
  moveMessagePortToContext,
  receiveMessageOnPort,
} from './worker-threads-marks';

const hostSetTimeout = globalThis.setTimeout.bind(globalThis);
const hostClearTimeout = globalThis.clearTimeout.bind(globalThis);
const savedHostSelf = typeof self !== 'undefined' ? self : undefined;
const savedHostPost =
  savedHostSelf !== undefined && typeof savedHostSelf.postMessage === 'function'
    ? savedHostSelf.postMessage
    : undefined;
const postToHost = (message: unknown, transfer?: Transferable[]): void => {
  if (savedHostPost !== undefined) {
    if (transfer !== undefined) Reflect.apply(savedHostPost, savedHostSelf, [message, transfer]);
    else Reflect.apply(savedHostPost, savedHostSelf, [message]);
    return;
  }
  if (transfer !== undefined) self.postMessage(message, transfer);
  else self.postMessage(message);
};
const noop = () => {};

const SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV');

const DEFAULT_WORKER_RESOURCE_LIMITS = {
  maxYoungGenerationSizeMb: 48,
  maxOldGenerationSizeMb: 2048,
  codeRangeSizeMb: 0,
  stackSizeMb: 4,
};

const RESOURCE_LIMIT_KEYS = [
  'maxYoungGenerationSizeMb',
  'maxOldGenerationSizeMb',
  'codeRangeSizeMb',
  'stackSizeMb',
] as const;

export function parseWorkerResourceLimits(raw: unknown): Record<string, number> {
  const out: Record<string, number> = { ...DEFAULT_WORKER_RESOURCE_LIMITS };
  if (!record(raw)) return out;
  for (const key of RESOURCE_LIMIT_KEYS) {
    const val = raw[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    if (key === 'maxOldGenerationSizeMb') {
      if (val >= 0) out[key] = Math.max(2, val);
    } else if (key === 'stackSizeMb') {
      if (val > 0) out[key] = val;
    } else if (val >= 0) {
      out[key] = val;
    }
  }
  return out;
}

/** Bounded structured encoding of worker uncaught values, preserving code/stack/cause/extras. */
export function serializeThreadError(value: unknown): string | undefined {
  const MAX_NODES = 128;
  const MAX_DEPTH = 6;
  const MAX_STR = 65536;
  const MAX_TOTAL = 262144;
  const nodes: unknown[][] = [];
  const seen = new Map<object, number>();
  const cap = (s: string) => (s.length > MAX_STR ? `${s.slice(0, MAX_STR)}...` : s);
  const encode = (v: unknown, depth: number): unknown => {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'undefined') return ['u'];
    if (typeof v === 'string') return cap(v);
    if (typeof v === 'number') {
      if (Number.isFinite(v) && !Object.is(v, -0)) return v;
      return ['n', Object.is(v, -0) ? '-0' : String(v)];
    }
    if (typeof v === 'bigint') {
      const s = String(v);
      return s.length <= 1024 ? ['bi', s] : cap(`${s}n`);
    }
    if (typeof v === 'symbol') {
      const regKey = Symbol.keyFor(v);
      if (regKey !== undefined) return ['symf', cap(regKey)];
      const d = v.description;
      return ['sym', typeof d === 'string' ? cap(d) : null];
    }
    if (typeof v === 'function') return `[Function: ${v.name || 'anonymous'}]`;
    const prior = seen.get(v);
    if (prior !== undefined) return ['r', prior];
    if (depth > MAX_DEPTH || nodes.length >= MAX_NODES) return '[Object]';
    const id = nodes.length;
    const node: unknown[] = [];
    nodes.push(node);
    seen.set(v, id);
    if (typeof DOMException === 'function' && v instanceof DOMException) {
      let stack: string | null = null;
      try {
        if (typeof v.stack === 'string') stack = cap(v.stack);
      } catch {
        // Ignore accessor failures.
      }
      node.push('dom', cap(String(v.message)), cap(String(v.name)), stack);
      return ['r', id];
    }
    if (isCloneableError(v) || v instanceof Error) {
      let name = 'Error';
      let baseCtor = 'Error';
      let hasMsg = false;
      let msg = '';
      let stack: string | null = null;
      try {
        if (typeof v.name === 'string') name = cap(v.name);
      } catch {
        // Ignore accessor failures.
      }
      try {
        if (typeof AggregateError === 'function' && v instanceof AggregateError) {
          baseCtor = 'AggregateError';
        } else {
          for (const key of Object.keys(CLONE_ERROR_CTORS)) {
            if (key !== 'Error' && v instanceof CLONE_ERROR_CTORS[key]!) {
              baseCtor = key;
              break;
            }
          }
        }
      } catch {
        // Ignore instanceof failures.
      }
      try {
        hasMsg = Object.hasOwn(v, 'message');
        if (hasMsg || typeof v.message === 'string') msg = cap(String(v.message));
      } catch {
        // Ignore accessor failures.
      }
      try {
        if (typeof v.stack === 'string') stack = cap(v.stack);
      } catch {
        // Ignore accessor failures.
      }
      const extras: Array<[string, unknown, boolean]> = [];
      let hasCause = false;
      let causeVal: unknown;
      try {
        if (Object.hasOwn(v, 'cause')) {
          hasCause = true;
          causeVal = Reflect.get(v, 'cause');
        }
      } catch {
        hasCause = false;
      }
      const addedKeys = new Set<string>(['name', 'message', 'stack', 'cause', '__proto__']);
      try {
        const code: unknown = Reflect.get(v, 'code');
        if (code !== undefined && (typeof code === 'string' || typeof code === 'number')) {
          const ownDesc = Object.getOwnPropertyDescriptor(v, 'code');
          extras.push([
            'code',
            encode(code, depth + 1),
            ownDesc ? Boolean(ownDesc.enumerable) : true,
          ]);
          addedKeys.add('code');
        }
      } catch {
        // Ignore accessor failures.
      }
      try {
        if (Object.hasOwn(v, 'errors') && !addedKeys.has('errors')) {
          const ownDesc = Object.getOwnPropertyDescriptor(v, 'errors');
          extras.push([
            'errors',
            encode(Reflect.get(v, 'errors'), depth + 1),
            ownDesc ? Boolean(ownDesc.enumerable) : false,
          ]);
          addedKeys.add('errors');
        }
      } catch {
        // Ignore accessor failures.
      }
      try {
        for (const key of Object.keys(v)) {
          if (extras.length >= 32) break;
          if (addedKeys.has(key) || key.length > 256) continue;
          addedKeys.add(key);
          try {
            extras.push([key, encode(Reflect.get(v, key), depth + 1), true]);
          } catch {
            // Skip throwing getters.
          }
        }
      } catch {
        // Ignore reflection failures.
      }
      const causeEnc = hasCause ? encode(causeVal, depth + 1) : null;
      node.push('err', name, hasMsg, msg, stack, hasCause, causeEnc, extras, baseCtor);
      return ['r', id];
    }
    if (Array.isArray(v)) {
      const len = Math.min(v.length, 64);
      const items: unknown[] = [];
      for (let i = 0; i < len; i++) {
        try {
          items.push(encode(v[i], depth + 1));
        } catch {
          items.push(['u']);
        }
      }
      node.push('arr', items);
      return ['r', id];
    }
    const entries: Array<[string, unknown]> = [];
    try {
      for (const key of Object.keys(v)) {
        if (entries.length >= 32) break;
        if (key === '__proto__' || key.length > 256) continue;
        try {
          entries.push([key, encode(Reflect.get(v, key), depth + 1)]);
        } catch {
          // Skip throwing getters.
        }
      }
    } catch {
      // Ignore reflection failures.
    }
    node.push('obj', entries);
    return ['r', id];
  };
  try {
    const root = encode(value, 0);
    const json = JSON.stringify({ r: root, n: nodes });
    return json.length <= MAX_TOTAL ? json : undefined;
  } catch {
    return undefined;
  }
}

function deserializeThreadError(text: string): { ok: true; value: unknown } | { ok: false } {
  if (text.length > 300_000) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (!record(parsed) || !Array.isArray(parsed.n) || parsed.n.length > 128) return { ok: false };
  const rawNodes = parsed.n;
  const objs: unknown[] = [];
  for (const node of rawNodes) {
    if (!Array.isArray(node)) return { ok: false };
    const kind: unknown = node[0];
    if (kind === 'obj' && node.length === 2 && Array.isArray(node[1])) {
      objs.push({});
    } else if (kind === 'arr' && node.length === 2 && Array.isArray(node[1])) {
      objs.push([]);
    } else if (
      kind === 'dom' &&
      node.length === 4 &&
      typeof node[1] === 'string' &&
      typeof node[2] === 'string' &&
      (node[3] === null || typeof node[3] === 'string')
    ) {
      const dom = new DOMException(node[1], node[2]);
      if (typeof node[3] === 'string') {
        try {
          dom.stack = node[3];
        } catch {
          // Non-writable stack.
        }
      }
      objs.push(dom);
    } else if (
      kind === 'err' &&
      (node.length === 8 || (node.length === 9 && typeof node[8] === 'string')) &&
      typeof node[1] === 'string' &&
      typeof node[2] === 'boolean' &&
      typeof node[3] === 'string' &&
      (node[4] === null || typeof node[4] === 'string') &&
      typeof node[5] === 'boolean' &&
      Array.isArray(node[7])
    ) {
      const name = node[1];
      const hasMsg = node[2];
      const msg = node[3];
      const ctorKey =
        typeof node[8] === 'string' &&
        (node[8] === 'AggregateError' || Object.hasOwn(CLONE_ERROR_CTORS, node[8]))
          ? node[8]
          : name;
      let err: Error;
      if (ctorKey === 'AggregateError' && typeof AggregateError === 'function') {
        err = hasMsg ? new AggregateError([], msg) : new AggregateError([]);
      } else if (Object.hasOwn(CLONE_ERROR_CTORS, ctorKey)) {
        const Ctor = CLONE_ERROR_CTORS[ctorKey]!;
        err = hasMsg || (ctorKey !== name && msg.length > 0) ? new Ctor(msg) : new Ctor();
      } else {
        err = hasMsg || msg.length > 0 ? new Error(msg) : new Error();
      }
      if (err.name !== name) err.name = name;
      if (typeof node[4] === 'string') err.stack = node[4];
      else if (node[4] === null) err.stack = undefined;
      objs.push(err);
    } else {
      return { ok: false };
    }
  }
  let steps = 0;
  let invalid = false;
  const decode = (v: unknown): unknown => {
    if (invalid || ++steps > 10_000) {
      invalid = true;
      return undefined;
    }
    if (v === null || typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number')
      return v;
    if (!Array.isArray(v)) {
      invalid = true;
      return undefined;
    }
    if (v[0] === 'u' && v.length === 1) return undefined;
    if (
      v[0] === 'n' &&
      v.length === 2 &&
      typeof v[1] === 'string' &&
      ['-0', 'NaN', 'Infinity', '-Infinity'].includes(v[1])
    )
      return Number(v[1]);
    if (v[0] === 'bi' && v.length === 2 && typeof v[1] === 'string' && /^-?\d+$/.test(v[1]))
      return BigInt(v[1]);
    if (v[0] === 'symf' && v.length === 2 && typeof v[1] === 'string') return Symbol.for(v[1]);
    if (v[0] === 'sym' && v.length === 2 && (v[1] === null || typeof v[1] === 'string'))
      return v[1] === null ? Symbol() : Symbol(v[1]);
    if (
      v[0] === 'r' &&
      v.length === 2 &&
      typeof v[1] === 'number' &&
      Number.isSafeInteger(v[1]) &&
      v[1] >= 0 &&
      v[1] < objs.length
    )
      return objs[v[1]];
    invalid = true;
    return undefined;
  };
  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i] as unknown[];
    const target = objs[i];
    if (node[0] === 'obj' && record(target) && Array.isArray(node[1])) {
      for (const entry of node[1]) {
        if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== 'string')
          return { ok: false };
        if (entry[0] === '__proto__' || Object.hasOwn(target, entry[0])) continue;
        Object.defineProperty(target, entry[0], {
          value: decode(entry[1]),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    } else if (node[0] === 'arr' && Array.isArray(target) && Array.isArray(node[1])) {
      for (const item of node[1]) target.push(decode(item));
    } else if (node[0] === 'err' && target instanceof Error && Array.isArray(node[7])) {
      if (node[5] === true) {
        Object.defineProperty(target, 'cause', {
          value: decode(node[6]),
          enumerable: false,
          writable: true,
          configurable: true,
        });
      }
      for (const entry of node[7]) {
        if (
          !Array.isArray(entry) ||
          entry.length !== 3 ||
          typeof entry[0] !== 'string' ||
          typeof entry[2] !== 'boolean'
        )
          return { ok: false };
        if (
          entry[0] === '__proto__' ||
          entry[0] === 'name' ||
          entry[0] === 'message' ||
          entry[0] === 'stack' ||
          entry[0] === 'cause'
        )
          continue;
        Object.defineProperty(target, entry[0], {
          value: decode(entry[1]),
          enumerable: entry[2],
          writable: true,
          configurable: true,
        });
      }
    }
    if (invalid) return { ok: false };
  }
  const root = decode(parsed.r);
  return invalid ? { ok: false } : { ok: true, value: root };
}

function asURL(value: unknown): URL | undefined {
  if (value instanceof URL) return value;
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.toString.call(value) === '[object URL]'
  ) {
    const href: unknown = Reflect.get(value, 'href');
    if (typeof href === 'string') {
      try {
        return new URL(href);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function parseDataUrlModule(url: URL, maxBytes: number): { source: string } | { error: Error } {
  const href = url.href;
  const hashIdx = href.indexOf('#');
  const withoutHash = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const commaIdx = withoutHash.indexOf(',');
  if (commaIdx < 5) {
    return { error: nodeError(TypeError, 'ERR_INVALID_URL', 'Invalid URL') };
  }
  const meta = withoutHash.slice(5, commaIdx);
  const body = withoutHash.slice(commaIdx + 1);
  if (body.length > maxBytes * 4 + 16) {
    throw fault('E2BIG', 'Worker data URL source exceeds limit');
  }
  const parts = meta.split(';').map((p) => p.trim());
  const mime = (parts[0] || 'text/plain').toLowerCase();
  const base64 = parts.length > 1 && parts[parts.length - 1].toLowerCase() === 'base64';
  if (mime === 'application/json') {
    return {
      error: nodeError(
        TypeError,
        'ERR_IMPORT_ATTRIBUTE_MISSING',
        `Module "${href}" needs an import attribute of "type: json"`,
      ),
    };
  }
  if (mime !== 'text/javascript' && mime !== 'application/javascript') {
    return {
      error: nodeError(
        RangeError,
        'ERR_UNKNOWN_MODULE_FORMAT',
        `Unknown module format: ${mime} for URL ${href}`,
      ),
    };
  }
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    if (ch === 0x25 && i + 2 < body.length) {
      const hex = body.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    if (ch > 0x7f) {
      for (const b of new TextEncoder().encode(body[i])) bytes.push(b);
    } else {
      bytes.push(ch);
    }
  }
  let rawBytes: Uint8Array;
  if (base64) {
    const ascii = Buffer.from(bytes)
      .toString('latin1')
      .replace(/[\t\n\f\r ]+/g, '');
    if (
      !/^[A-Za-z0-9+/]*={0,2}$/.test(ascii) ||
      ascii.length % 4 === 1 ||
      (ascii.includes('=') && ascii.length % 4 !== 0)
    ) {
      return { error: nodeError(TypeError, 'ERR_INVALID_URL', 'Invalid URL') };
    }
    rawBytes = Uint8Array.from(Buffer.from(ascii, 'base64'));
  } else {
    rawBytes = Uint8Array.from(bytes);
  }
  if (rawBytes.byteLength > maxBytes) {
    throw fault('E2BIG', 'Worker data URL source exceeds limit');
  }
  return { source: new TextDecoder('utf-8', { fatal: false }).decode(rawBytes) };
}

interface UtilizationSnapshot {
  idle: number;
  active: number;
  utilization: number;
}

function isUtilizationLike(v: unknown): v is { idle: number; active: number } {
  return record(v) && typeof v.idle === 'number' && typeof v.active === 'number';
}

function computeWorkerElu(startMs: number, util1?: unknown, util2?: unknown): UtilizationSnapshot {
  if (util2) {
    if (!isUtilizationLike(util1) || !isUtilizationLike(util2)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "utilization1" and "utilization2" arguments must be eventLoopUtilization objects.',
      );
    }
    const idle = util1.idle - util2.idle;
    const active = util1.active - util2.active;
    const total = idle + active;
    return { idle, active, utilization: active === 0 && total === 0 ? 0 : active / total };
  }
  const elapsed = Math.max(0, performance.now() - startMs);
  if (util1) {
    if (!isUtilizationLike(util1)) {
      throw nodeError(
        TypeError,
        'ERR_INVALID_ARG_TYPE',
        'The "utilization1" argument must be an eventLoopUtilization object.',
      );
    }
    const idle = 0 - util1.idle;
    const active = elapsed - util1.active;
    const total = idle + active;
    return { idle, active, utilization: active === 0 && total === 0 ? 0 : active / total };
  }
  return { idle: 0, active: elapsed, utilization: elapsed > 0 ? 1 : 0 };
}

export interface CreateWorkerThreadsContext {
  port: MessagePort;
  data: unknown;
  id: number;
  parentTid?: number;
  name?: string;
  threadPorts?: MessagePort[];
  portStates?: unknown;
  environmentData?: unknown;
  tidSab?: SharedArrayBuffer;
  scope?: string;
  resourceLimits?: unknown;
}

export interface CreateWorkerThreadsExtras {
  scope?: string;
  tidSab?: SharedArrayBuffer;
  isVmContext?: (obj: object) => boolean;
  installGlobals?: boolean;
  emitWorker?: (worker: object) => void;
  emitWarning?: (message: string, type?: string, code?: string) => void;
  emitWorkerMessage?: (value: unknown, sourceTid: number) => void;
  hasWorkerMessageListeners?: () => boolean;
}

export function createWorkerThreads(
  defaults: () => { cwd: string; env: Record<string, unknown>; pid: number; execArgv: string[] },
  retain: () => void,
  release: () => void,
  output: (stream: 'stdout' | 'stderr', bytes: Uint8Array) => void,
  context?: CreateWorkerThreadsContext,
  extras: CreateWorkerThreadsExtras = {},
) {
  ensureChannelPrototypes();
  setThreadPortWarn(extras.emitWarning ? (msg) => extras.emitWarning?.(msg) : undefined);
  const environmentData = new Map<unknown, unknown>();
  if (context?.environmentData instanceof Map) {
    for (const [key, val] of context.environmentData) environmentData.set(key, val);
  }
  const parent = context
    ? createThreadPort(context.port, retain, release, false, {
        lazy: false,
        initialPeerTid: context.parentTid,
      })
    : undefined;
  const workerData = context
    ? wrapReceivedThreadPorts(
        context.data,
        context.threadPorts,
        retain,
        release,
        context.portStates,
      )
    : null;
  const currentThreadName = context ? (context.name ?? 'WorkerThread') : '';
  const scope = extras.scope ?? context?.scope;
  const sharedTidSab = extras.tidSab ?? context?.tidSab ?? new SharedArrayBuffer(4);
  const tidView = new Int32Array(sharedTidSab, 0, 1);
  const isVmContext = extras.isVmContext;
  const broadcastCtor =
    scope !== undefined
      ? createScopedBroadcastChannel(retain, release, `ibbc:${scope}:`)
      : globalThis.BroadcastChannel;
  const ownResourceLimits = context ? parseWorkerResourceLimits(context.resourceLimits) : {};

  function setEnvironmentData(key: unknown, value?: unknown): void {
    if (value === undefined) {
      environmentData.delete(key);
    } else {
      environmentData.set(key, value);
    }
  }

  function getEnvironmentData(key: unknown): unknown {
    return environmentData.get(key);
  }

  function postMessageToThread(
    threadId: unknown,
    value: unknown,
    transferList?: unknown,
    timeout?: unknown,
  ): Promise<void> {
    if (typeof threadId !== 'number') {
      return Promise.reject(
        nodeError(
          TypeError,
          'ERR_INVALID_ARG_TYPE',
          'The "threadId" argument must be of type number.',
        ),
      );
    }
    if (!Number.isSafeInteger(threadId) || threadId < 0) {
      return Promise.reject(
        nodeError(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "threadId" is out of range.'),
      );
    }
    let resolvedTransfer: unknown = transferList;
    let resolvedTimeout: unknown = timeout;
    if (typeof transferList === 'number' && resolvedTimeout === undefined) {
      resolvedTimeout = transferList;
      resolvedTransfer = undefined;
    }
    if (resolvedTimeout !== undefined) {
      try {
        validateInteger(resolvedTimeout, 'timeout', 0);
      } catch (err) {
        return Promise.reject(err);
      }
    }
    const selfThreadId = context?.id ?? 0;
    if (threadId === selfThreadId) {
      return Promise.reject(
        nodeError(
          Error,
          'ERR_WORKER_MESSAGING_SAME_THREAD',
          'Cannot post message to the same thread',
        ),
      );
    }
    const hostSelf: unknown =
      savedHostPost !== undefined ? savedHostSelf : Reflect.get(globalThis, 'self');
    const hostPost: unknown =
      savedHostPost !== undefined
        ? savedHostPost
        : record(hostSelf)
          ? hostSelf.postMessage
          : undefined;
    if (typeof hostPost !== 'function') {
      return Promise.reject(
        nodeError(
          Error,
          'ERR_WORKER_MESSAGING_FAILED',
          'Cannot find the destination thread or listener',
        ),
      );
    }
    let prepared: ReturnType<typeof prepareThreadTransfer>;
    try {
      prepared = prepareThreadTransfer(value, resolvedTransfer, undefined, true);
      if (prepared.size > runtimePolicyLimits().child.threadMessageBytes) {
        prepared.discard();
        return Promise.reject(fault('E2BIG', 'Thread message exceeds limit'));
      }
    } catch (err) {
      return Promise.reject(err);
    }
    const { wireValue, nativeTransfer, threadPorts, portStates, transferBuffers } = prepared.commit(
      threadId,
      true,
    );
    const reply = new NativeMessageChannel();
    retain();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          hostClearTimeout(timer);
          timer = undefined;
        }
        reply.port1.onmessage = null;
        try {
          reply.port1.close();
        } catch {
          // Best effort.
        }
        release();
        if (err) reject(err);
        else resolve();
      };
      reply.port1.onmessage = captured((ev: MessageEvent<unknown>) => {
        const data = ev.data;
        if (!record(data) || data.version !== VERSION) return;
        if (data.type === 'ok') {
          done();
        } else if (data.type === 'error') {
          const code =
            data.code === 'ERR_WORKER_MESSAGING_ERRORED'
              ? 'ERR_WORKER_MESSAGING_ERRORED'
              : data.code === 'ERR_WORKER_MESSAGING_TIMEOUT'
                ? 'ERR_WORKER_MESSAGING_TIMEOUT'
                : 'ERR_WORKER_MESSAGING_FAILED';
          const msg =
            code === 'ERR_WORKER_MESSAGING_ERRORED'
              ? 'The target thread threw an error while handling the message'
              : code === 'ERR_WORKER_MESSAGING_TIMEOUT'
                ? 'Posting message to thread timed out'
                : 'Cannot find the destination thread or listener';
          done(nodeError(Error, code, msg));
        }
      });
      if (typeof resolvedTimeout === 'number') {
        timer = hostSetTimeout(
          captured(() => {
            done(
              nodeError(
                Error,
                'ERR_WORKER_MESSAGING_TIMEOUT',
                'Posting message to thread timed out',
              ),
            );
          }),
          resolvedTimeout,
        );
      }
      try {
        Reflect.apply(hostPost, hostSelf, [
          {
            type: 'thread-message',
            version: VERSION,
            targetTid: threadId,
            sourceTid: selfThreadId,
            value: wireValue,
            replyPort: reply.port2,
            ...(threadPorts.length ? { threadPorts, portStates } : {}),
            ...(transferBuffers.length ? { transferBuffers } : {}),
          },
          [reply.port2, ...nativeTransfer],
        ]);
      } catch (err) {
        reply.port2.close();
        for (const tp of threadPorts) {
          try {
            tp.postMessage({ version: VERSION, type: 'close' });
            tp.close();
          } catch {
            // Peer gone.
          }
        }
        for (const item of nativeTransfer) {
          if (isNativeMessagePort(item)) {
            try {
              item.close();
            } catch {
              // Best effort.
            }
          }
        }
        done(err instanceof Error ? err : fault('EIO', String(err)));
      }
    });
  }

  function handleThreadMessage(message: Record<string, unknown>): void {
    const replyPort = message.replyPort;
    if (!(replyPort instanceof MessagePort)) return;
    const rawPorts = Array.isArray(message.threadPorts)
      ? message.threadPorts.filter((item): item is MessagePort => item instanceof MessagePort)
      : undefined;
    const closeTransferred = () => {
      if (!rawPorts) return;
      for (const p of rawPorts) {
        try {
          p.postMessage({ version: VERSION, type: 'close' });
          p.close();
        } catch {
          // Best effort.
        }
      }
    };
    const sendReply = (payload: Record<string, unknown>) => {
      try {
        replyPort.postMessage({ version: VERSION, ...payload });
      } catch {
        // Sender gone or timed out.
      } finally {
        try {
          replyPort.close();
        } catch {
          // Best effort.
        }
      }
    };
    if (!extras.hasWorkerMessageListeners?.()) {
      closeTransferred();
      sendReply({ type: 'error', code: 'ERR_WORKER_MESSAGING_FAILED' });
      return;
    }
    const sourceTid =
      typeof message.sourceTid === 'number' && Number.isSafeInteger(message.sourceTid)
        ? message.sourceTid
        : 0;
    const wrapped = wrapReceivedThreadPorts(
      message.value,
      rawPorts,
      retain,
      release,
      message.portStates,
    );
    try {
      extras.emitWorkerMessage?.(wrapped, sourceTid);
      sendReply({ type: 'ok' });
    } catch {
      sendReply({ type: 'error', code: 'ERR_WORKER_MESSAGING_ERRORED' });
    }
  }

  type ControlItem =
    | { kind: 'error'; error: unknown; minReceived?: number }
    | { kind: 'exit'; code: number; error?: unknown; hasError?: boolean; minReceived?: number };

  class GuestWorker extends EventEmitter {
    #threadId = -1;
    #threadName: string | null = null;
    #stdout: Readable | null;
    #stderr: Readable | null;
    #settled = false;
    #holding = false;
    #handleRefed = true;
    #portRefed = false;
    #resourceLimits: Record<string, number>;
    #startedAt = performance.now();
    #performance: {
      eventLoopUtilization: (u1?: unknown, u2?: unknown) => UtilizationSnapshot;
    };
    #messaging: ReturnType<typeof createThreadPort>;
    #terminate: () => Promise<number | undefined>;
    #syncHold: () => void;

    constructor(filename: unknown, options: unknown = {}) {
      super();
      if (!record(options)) throw invalidArgType('options', 'Object', options);
      if (options.stdin)
        throw fault('ENOSYS', 'Worker stdin stream is not supported in browser Workers');
      const rawName = options.name;
      let workerName = 'WorkerThread';
      if (rawName) {
        if (typeof rawName !== 'string') {
          throw nodeError(
            TypeError,
            'ERR_INVALID_ARG_TYPE',
            'The "options.name" property must be of type string.',
          );
        }
        workerName = rawName.trim();
      }
      if (
        new TextEncoder().encode(workerName).byteLength >
        runtimePolicyLimits().child.threadMessageBytes
      )
        throw fault('E2BIG', 'Worker name exceeds limit');
      const inherited = defaults();
      if (options.execArgv && !Array.isArray(options.execArgv)) {
        throw invalidArgType('options.execArgv', 'Array', options.execArgv);
      }
      const rawExecArgv = (options.execArgv || inherited.execArgv) as unknown[];
      let execArgv: string[];
      try {
        execArgv = parseExecArgv(rawExecArgv).argv;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw nodeError(
          Error,
          'ERR_WORKER_INVALID_EXEC_ARGV',
          `Initiated Worker with invalid execArgv flags: ${msg}`,
        );
      }
      const isEval = Boolean(options.eval);
      let isDataUrl = false;
      let evalSource: string | undefined;
      let resolvedPath: string | undefined;
      let deferredError: Error | undefined;
      const urlObj = asURL(filename);
      if (isEval) {
        if (typeof filename !== 'string') {
          throw nodeError(
            TypeError,
            'ERR_INVALID_ARG_VALUE',
            `The property 'options.eval' must be false when 'filename' is not a string. Received ${String(options.eval)}`,
          );
        }
        if (
          new TextEncoder().encode(filename).byteLength > runtimePolicyLimits().modules.sourceBytes
        )
          throw fault('E2BIG', 'Worker eval source exceeds limit');
        evalSource = filename;
      } else if (urlObj) {
        if (urlObj.protocol === 'data:') {
          isDataUrl = true;
          const parsed = parseDataUrlModule(urlObj, runtimePolicyLimits().modules.sourceBytes);
          if ('error' in parsed) deferredError = parsed.error;
          else evalSource = parsed.source;
        } else if (urlObj.protocol === 'file:') {
          resolvedPath = fileURLToPath(urlObj);
          if (resolvedPath.includes('\0'))
            throw fault('EINVAL', 'Worker path must not contain NUL bytes');
        } else {
          throw nodeError(TypeError, 'ERR_INVALID_URL_SCHEME', 'The URL must be of scheme file');
        }
      } else if (typeof filename === 'string') {
        if (
          !filename.startsWith('/') &&
          !filename.startsWith('./') &&
          !filename.startsWith('../')
        ) {
          const hint = filename.startsWith('file://')
            ? ' Wrap file:// URLs with `new URL`.'
            : filename.startsWith('data:')
              ? ' Wrap data: URLs with `new URL`.'
              : '';
          throw nodeError(
            TypeError,
            'ERR_WORKER_PATH',
            `The worker script or module filename must be an absolute path or a relative path starting with './' or '../'.${hint} Received ${JSON.stringify(filename)}`,
          );
        }
        if (filename.includes('\0'))
          throw fault('EINVAL', 'Worker path must not contain NUL bytes');
        resolvedPath = path.resolve(inherited.cwd, filename);
      } else {
        throw invalidArgType('filename', ['string', 'URL'], filename);
      }
      const extraArgv: string[] = [];
      if (options.argv) {
        if (!Array.isArray(options.argv))
          throw invalidArgType('options.argv', 'Array', options.argv);
        if (options.argv.length > 4096) throw fault('E2BIG', 'Worker argv exceeds limit');
        let argvBytes = 0;
        const limit = runtimePolicyLimits().child.threadMessageBytes;
        for (const item of options.argv) {
          const str = String(item);
          if (str.includes('\0')) throw fault('EINVAL', 'Worker argv must not contain NUL bytes');
          argvBytes += str.length * 2;
          if (argvBytes > limit) throw fault('E2BIG', 'Worker argv exceeds limit');
          extraArgv.push(str);
        }
      }
      const suppliedEnv = options.env;
      if (suppliedEnv === SHARE_ENV)
        throw fault('ENOSYS', 'SHARE_ENV is not supported across browser Workers');
      if (suppliedEnv !== undefined && suppliedEnv !== null && typeof suppliedEnv !== 'object') {
        throw nodeError(
          TypeError,
          'ERR_INVALID_ARG_TYPE',
          `The "options.env" property must be of type object or one of undefined, null, or worker_threads.SHARE_ENV. Received ${determineSpecificType(suppliedEnv)}`,
        );
      }
      // Copy before creating resources or returning to guest code. Explicit env
      // replaces inheritance; neither the parent nor options object is shared.
      const env: Record<string, string> = Object.create(null);
      if (suppliedEnv !== undefined && suppliedEnv !== null) {
        for (const [key, value] of Object.entries(suppliedEnv)) {
          if (key === '__proto__') continue;
          env[key] = `${value as string}`;
        }
      } else {
        for (const [key, value] of Object.entries(inherited.env)) {
          if (key === '__proto__' || value === undefined) continue;
          env[key] = `${value as string}`;
        }
      }
      if (typeof env.NODE_OPTIONS === 'string' && env.NODE_OPTIONS.trim().length > 0) {
        const tokens = nodeOptionTokens(env.NODE_OPTIONS);
        if (!Array.isArray(tokens)) {
          throw nodeError(
            Error,
            'ERR_WORKER_INVALID_EXEC_ARGV',
            `Initiated Worker with invalid NODE_OPTIONS: ${tokens.problem}`,
          );
        }
        try {
          parseExecArgv(tokens);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          throw nodeError(
            Error,
            'ERR_WORKER_INVALID_EXEC_ARGV',
            `Initiated Worker with invalid execArgv flags: ${msg}`,
          );
        }
      }
      const workerLimits = parseWorkerResourceLimits(options.resourceLimits);
      // Snapshot and validate synchronously before detaching ports or requesting host resources.
      const envPrepared =
        environmentData.size > 0 ? prepareThreadTransfer(environmentData, []) : undefined;
      if (envPrepared && envPrepared.size > runtimePolicyLimits().child.threadMessageBytes)
        throw fault('E2BIG', 'Thread environmentData exceeds limit');
      const prepared = prepareThreadTransfer(options.workerData, options.transferList);
      if (prepared.size > runtimePolicyLimits().child.threadMessageBytes)
        throw fault('E2BIG', 'Thread message exceeds limit');
      const assignedTid = Atomics.add(tidView, 0, 1) + 1;
      if (assignedTid <= 0) throw fault('EAGAIN', 'Thread id overflow');
      ensureLivenessChannel();
      this.#threadId = assignedTid;
      this.#threadName = workerName;
      this.#resourceLimits = workerLimits;
      const control = new NativeMessageChannel();
      const messages = new NativeMessageChannel();
      this.#messaging = createThreadPort(messages.port1, noop, noop, false, {
        lazy: false,
        initialPeerTid: assignedTid,
        wrapRetain: retain,
        wrapRelease: release,
      });
      const outInfo = {
        stdout: { wants: false, touched: false, unacked: 0 },
        stderr: { wants: false, touched: false, unacked: 0 },
      };
      let untouchedTimer: ReturnType<typeof setTimeout> | undefined;
      const isTouched = (name: 'stdout' | 'stderr', s: Readable) => {
        if (outInfo[name].touched) return true;
        if (s.readableFlowing !== null || s.listenerCount('readable') > 0) {
          outInfo[name].touched = true;
          return true;
        }
        return false;
      };
      const flushAcks = () => {
        if (this.#settled) return;
        if (
          untouchedTimer === undefined &&
          outInfo.stdout.unacked <= 0 &&
          outInfo.stderr.unacked <= 0
        )
          return;
        const limit = runtimePolicyLimits().child.outputBytes;
        let ack = 0;
        for (const name of ['stdout', 'stderr'] as const) {
          const info = outInfo[name];
          if (info.unacked <= 0) continue;
          const s = name === 'stdout' ? this.#stdout : this.#stderr;
          if (
            !s ||
            s.destroyed ||
            (s.readableLength <= limit &&
              (!isTouched(name, s) || info.wants || s.readableLength === 0))
          ) {
            ack += info.unacked;
            info.unacked = 0;
          }
        }
        if (ack > 0) {
          try {
            control.port1.postMessage({ type: 'output-ack', version: VERSION, bytes: ack });
          } catch {
            // Closed.
          }
        }
        const deadlocked = (lim: number) =>
          (['stdout', 'stderr'] as const).some((name) => {
            const s = name === 'stdout' ? this.#stdout : this.#stderr;
            if (!s || s.destroyed || outInfo[name].unacked <= 0 || s.readableLength <= lim)
              return false;
            return !isTouched(name, s) || outInfo[name].wants;
          });
        if (deadlocked(limit)) {
          if (untouchedTimer === undefined) {
            untouchedTimer = hostSetTimeout(
              captured(() => {
                untouchedTimer = undefined;
                if (this.#settled) return;
                if (!deadlocked(runtimePolicyLimits().child.outputBytes)) {
                  flushAcks();
                  return;
                }
                try {
                  control.port1.postMessage({ type: 'kill', version: VERSION });
                } catch {
                  // Closed.
                }
                markThreadDead(assignedTid);
                finish(1, fault('E2BIG', 'Thread output exceeds limit'), true);
              }),
              500,
            );
          }
        } else if (untouchedTimer !== undefined) {
          hostClearTimeout(untouchedTimer);
          untouchedTimer = undefined;
        }
      };
      const mkPipe = (name: 'stdout' | 'stderr') => {
        const s = new Readable({
          highWaterMark: Math.min(16384, runtimePolicyLimits().child.outputBytes),
          read() {
            outInfo[name].wants = true;
            if (this.readableLength <= runtimePolicyLimits().child.outputBytes) flushAcks();
            if (outInfo[name].unacked > 0 || untouchedTimer !== undefined)
              queueMicrotask(flushAcks);
          },
          destroy(err, cb) {
            cb(err);
            flushAcks();
          },
        });
        s.on('newListener', (ev: string | symbol) => {
          if (ev === 'data' || ev === 'readable')
            queueMicrotask(() => {
              outInfo[name].touched = true;
              flushAcks();
            });
        });
        s.on('resume', () => {
          outInfo[name].touched = true;
          flushAcks();
        });
        return s;
      };
      this.#stdout = options.stdout ? mkPipe('stdout') : null;
      this.#stderr = options.stderr ? mkPipe('stderr') : null;
      this.#performance = {
        eventLoopUtilization: (u1?: unknown, u2?: unknown) =>
          this.#settled
            ? { idle: 0, active: 0, utilization: 0 }
            : computeWorkerElu(this.#startedAt, u1, u2),
      };
      let resolveExit: (code: number) => void = () => {};
      const exit = new Promise<number>((resolve) => {
        resolveExit = resolve;
      });
      this.#syncHold = () => {
        const need = !this.#settled && (this.#handleRefed || this.#portRefed);
        if (need === this.#holding) return;
        this.#holding = need;
        if (need) retain();
        else release();
      };
      this.#syncHold();
      this.on('newListener', (ev: string | symbol) => {
        if (this.#settled || ev !== 'message') return;
        if (this.listenerCount('message') === 0) {
          this.#portRefed = true;
          this.#syncHold();
        }
      });
      this.on('removeListener', (ev: string | symbol) => {
        if (this.#settled || ev !== 'message') return;
        if (this.listenerCount('message') === 0) {
          this.#portRefed = false;
          this.#syncHold();
        }
      });

      let online = false;
      let emittedFromWorker = 0;
      let flushing = false;
      const controlQueue: ControlItem[] = [];
      let flushTimer: ReturnType<typeof setTimeout> | undefined;
      let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
      let waitedItem: ControlItem | undefined;
      let forceReady = false;
      let spawnFailed = deferredError !== undefined;

      const clearFallback = () => {
        if (fallbackTimer !== undefined) {
          hostClearTimeout(fallbackTimer);
          fallbackTimer = undefined;
        }
        waitedItem = undefined;
        forceReady = false;
      };

      const teardown = () => {
        clearFallback();
        if (flushTimer !== undefined) {
          hostClearTimeout(flushTimer);
          flushTimer = undefined;
        }
        if (untouchedTimer !== undefined) {
          hostClearTimeout(untouchedTimer);
          untouchedTimer = undefined;
        }
        controlQueue.length = 0;
        control.port1.onmessage = null;
        control.port1.close();
        this.#messaging.stop();
        this.#threadId = -1;
        this.#threadName = null;
        if (this.#stdout && !this.#stdout.destroyed) this.#stdout.push(null);
        if (this.#stderr && !this.#stderr.destroyed) this.#stderr.push(null);
      };

      const releaseAndResolve = (code: number) => {
        resolveExit(code);
        if (this.#holding) {
          this.#holding = false;
          release();
        }
      };

      const finish = (code: number, error?: unknown, hasError = false) => {
        if (this.#settled) return;
        this.#settled = true;
        teardown();
        let fatalErr: { value: unknown } | undefined;
        try {
          if (hasError) {
            try {
              this.emit('error', error);
            } catch (err) {
              if (!offerUncaught(err)) fatalErr = { value: err };
            }
          }
          if (!fatalErr) {
            this.removeAllListeners('message');
            this.removeAllListeners('messageerror');
            try {
              this.emit('exit', code);
            } catch (err) {
              if (!offerUncaught(err)) fatalErr = { value: err };
            }
          }
        } finally {
          releaseAndResolve(code);
        }
        if (fatalErr) throw fatalErr.value;
      };

      const inScope = captured((fn: () => void) => fn());

      const scheduleFlush = () => {
        if (this.#settled || flushTimer !== undefined) return;
        flushTimer = hostSetTimeout(() => {
          flushTimer = undefined;
          inScope(flushControl);
        }, 0);
      };

      const emitOnlineAndAttach = () => {
        if (online || this.#settled) return;
        online = true;
        try {
          this.emit('online');
        } finally {
          if (!this.#settled) {
            this.#messaging.api.on('message', (val: unknown) => {
              emittedFromWorker++;
              if (controlQueue.length > 0) scheduleFlush();
              if (this.#settled) return;
              this.emit('message', val);
            });
          }
        }
      };

      this.#messaging.api.on('close', () => {
        if (!this.#settled && controlQueue.length > 0) scheduleFlush();
      });

      const flushControl = () => {
        if (flushing || this.#settled) return;
        flushing = true;
        try {
          while (!this.#settled && controlQueue.length > 0) {
            const head = controlQueue[0];
            const forced = forceReady && waitedItem === head;
            let headReady = forced;
            if (!headReady) {
              if (head.minReceived !== undefined) {
                headReady = emittedFromWorker >= head.minReceived;
              } else if (!online && !this.#messaging.hasIncoming()) {
                headReady = true;
              } else if (
                online &&
                this.#messaging.isPeerClosed() &&
                !this.#messaging.hasIncoming()
              ) {
                headReady = true;
              }
            }
            if (!headReady) {
              if (waitedItem !== head) {
                clearFallback();
                waitedItem = head;
                const delay = head.minReceived !== undefined ? 1000 : 10;
                fallbackTimer = hostSetTimeout(() => {
                  fallbackTimer = undefined;
                  if (waitedItem === head) forceReady = true;
                  inScope(flushControl);
                }, delay);
              }
              return;
            }
            if (forced && !online && this.#messaging.hasIncoming()) {
              scheduleFlush();
              emitOnlineAndAttach();
              return;
            }
            if (forced && online && this.#messaging.hasIncoming()) {
              scheduleFlush();
              return;
            }
            controlQueue.shift();
            clearFallback();
            if (head.kind === 'error') {
              try {
                this.emit('error', head.error);
              } catch (err) {
                if (offerUncaught(err)) {
                  if (controlQueue.length > 0) scheduleFlush();
                  return;
                }
                this.#settled = true;
                teardown();
                releaseAndResolve(1);
                throw err;
              }
              if (controlQueue.length > 0) {
                scheduleFlush();
                return;
              }
            } else {
              finish(head.code, head.error, head.hasError === true);
              return;
            }
          }
        } finally {
          flushing = false;
        }
      };

      this.#terminate = () => {
        if (this.#settled) return Promise.resolve(undefined);
        this.ref();
        if (!spawnFailed) {
          try {
            control.port1.postMessage({ type: 'kill', version: VERSION });
          } catch {
            // Closed.
          }
        }
        return exit;
      };

      if (deferredError) {
        prepared.discard();
        messages.port2.close();
        control.port2.close();
        const err = deferredError;
        flushTimer = hostSetTimeout(() => {
          flushTimer = undefined;
          inScope(() => {
            if (this.#settled) return;
            try {
              emitOnlineAndAttach();
            } catch (thrown) {
              if (!offerUncaught(thrown)) {
                this.#settled = true;
                teardown();
                releaseAndResolve(1);
                throw thrown;
              }
            }
            controlQueue.push({ kind: 'error', error: err, minReceived: 0 });
            controlQueue.push({ kind: 'exit', code: 1, minReceived: 0 });
            flushControl();
          });
        }, 0);
        return;
      }

      const envData = envPrepared ? envPrepared.commit().wireValue : undefined;
      const {
        wireValue: data,
        nativeTransfer,
        threadPorts,
        portStates,
      } = prepared.commit(assignedTid, true);

      // Startup has no deadline, as in Node. The host answers every start request
      // with 'spawned' or 'error', and ordering against the direct messages port is
      // enforced by gating message forwarding on online and queueing error/exit.
      control.port1.onmessage = captured((event: MessageEvent<unknown>) => {
        const message = event.data;
        if (this.#settled || !record(message) || message.version !== VERSION) return;
        if (message.type === 'spawned') {
          // Logical threadId is already assigned synchronously via the shared allocator.
        } else if (message.type === 'thread-online') {
          emitOnlineAndAttach();
        } else if (message.type === 'thread-error' && typeof message.message === 'string') {
          let payload: unknown;
          const decoded =
            typeof message.serialized === 'string'
              ? deserializeThreadError(message.serialized)
              : { ok: false as const };
          if (decoded.ok) {
            payload = decoded.value;
          } else {
            const errName = typeof message.name === 'string' ? message.name : 'Error';
            const Ctor = Object.hasOwn(CLONE_ERROR_CTORS, errName)
              ? (CLONE_ERROR_CTORS[errName] ?? Error)
              : Error;
            const err = new Ctor(message.message);
            if (!Object.hasOwn(CLONE_ERROR_CTORS, errName)) err.name = errName;
            payload = err;
          }
          const minReceived =
            typeof message.threadSent === 'number' &&
            Number.isSafeInteger(message.threadSent) &&
            message.threadSent >= 0
              ? message.threadSent
              : undefined;
          controlQueue.push({ kind: 'error', error: payload, minReceived });
          flushControl();
        } else if (
          message.type === 'output' &&
          (message.stream === 'stdout' || message.stream === 'stderr') &&
          message.bytes instanceof Uint8Array
        ) {
          if (message.bytes.byteLength === 0) return;
          const cost =
            typeof message.cost === 'number' &&
            Number.isSafeInteger(message.cost) &&
            message.cost > 0
              ? message.cost
              : message.bytes.byteLength;
          outInfo[message.stream].unacked += cost;
          try {
            // Only bytes retained in a Readable count; unpiped output continues to the
            // parent's own stream, whose destination owns its bounds.
            const pipe = message.stream === 'stdout' ? this.#stdout : this.#stderr;
            if (!pipe) output(message.stream, message.bytes);
            else if (!pipe.destroyed)
              outInfo[message.stream].wants = pipe.push(Buffer.from(message.bytes));
          } finally {
            flushAcks();
          }
        } else if (message.type === 'exit' && typeof message.code === 'number') {
          const minReceived =
            typeof message.ipcSent === 'number' &&
            Number.isSafeInteger(message.ipcSent) &&
            message.ipcSent >= 0
              ? message.ipcSent
              : undefined;
          if (minReceived === undefined) markThreadDead(assignedTid);
          controlQueue.push({ kind: 'exit', code: message.code, minReceived });
          flushControl();
        } else if (message.type === 'error' && typeof message.message === 'string') {
          markThreadDead(assignedTid);
          controlQueue.push({
            kind: 'exit',
            code: 1,
            error: fault(typeof message.code === 'string' ? message.code : 'EIO', message.message),
            hasError: true,
            minReceived: 0,
          });
          flushControl();
        }
      });
      const entryArg = isDataUrl ? '[data url]' : isEval ? '[worker eval]' : resolvedPath!;
      try {
        postToHost(
          {
            type: 'spawn-child',
            version: VERSION,
            command: 'node',
            args: [entryArg, ...extraArgv],
            execArgv,
            options: { cwd: inherited.cwd, env },
            stdinPipe: false,
            stdinInherit: false,
            stdio: [null, this.#stdout ? null : 'inherit', this.#stderr ? null : 'inherit'],
            port: control.port2,
            thread: {
              port: messages.port2,
              data,
              processId: inherited.pid,
              threadId: assignedTid,
              parentTid: context?.id ?? 0,
              tidSab: sharedTidSab,
              timeOrigin: globalThis.performance.timeOrigin,
              name: workerName,
              resourceLimits: { ...workerLimits },
              ...(scope !== undefined ? { scope } : {}),
              ...(isDataUrl ? { dataUrl: true } : {}),
              ...(evalSource !== undefined ? { evalSource } : {}),
              ...(envData !== undefined ? { environmentData: envData } : {}),
              ...(threadPorts.length ? { threadPorts, portStates } : {}),
              ...(nativeTransfer.length ? { transfer: nativeTransfer } : {}),
            },
          },
          [control.port2, messages.port2, ...nativeTransfer],
        );
        const dc = getLoadedDiagnosticsChannel();
        if (dc) {
          const ch = dc.channel('worker_threads');
          if (ch.hasSubscribers) ch.publish({ worker: this });
        }
        extras.emitWorker?.(this);
      } catch (error) {
        spawnFailed = true;
        markThreadDead(assignedTid);
        messages.port2.close();
        control.port2.close();
        for (const tp of threadPorts) {
          try {
            tp.postMessage({ version: VERSION, type: 'close' });
          } catch {
            // Peer gone.
          }
        }
        for (const item of nativeTransfer) {
          if (isNativeMessagePort(item)) {
            try {
              item.close();
            } catch {
              // Best effort.
            }
          }
        }
        const err = error instanceof Error ? error : fault('EIO', String(error));
        flushTimer = hostSetTimeout(() => {
          flushTimer = undefined;
          inScope(() => finish(1, err, true));
        }, 0);
      }
    }

    get threadId(): number {
      return this.#threadId;
    }

    get threadName(): string | null {
      return this.#threadName;
    }

    get stdin(): null {
      return null;
    }

    get stdout(): Readable | null {
      return this.#stdout;
    }

    get stderr(): Readable | null {
      return this.#stderr;
    }

    get resourceLimits(): Record<string, number> {
      return this.#settled ? {} : { ...this.#resourceLimits };
    }

    get performance(): {
      eventLoopUtilization: (u1?: unknown, u2?: unknown) => UtilizationSnapshot;
    } {
      return this.#performance;
    }

    ref(): this {
      if (!this.#settled) {
        this.#handleRefed = true;
        if (this.listenerCount('message') > 0) this.#portRefed = true;
        this.#syncHold();
      }
      return this;
    }

    unref(): this {
      if (!this.#settled) {
        this.#handleRefed = false;
        this.#portRefed = false;
        this.#syncHold();
      }
      return this;
    }

    terminate(callback?: unknown) {
      const promise = this.#terminate();
      if (typeof callback === 'function') {
        extras.emitWarning?.(
          'Passing a callback to worker.terminate() is deprecated. It returns a Promise instead.',
          'DeprecationWarning',
          'DEP0132',
        );
        void promise.then((code) => {
          (callback as (err: null, exitCode: number | undefined) => void)(null, code);
        });
      }
      return promise;
    }

    postMessage(value: unknown, transfer?: unknown) {
      if (arguments.length === 0) {
        throw nodeError(TypeError, 'ERR_MISSING_ARGS', 'The "value" argument must be specified');
      }
      this.#messaging.api.postMessage(value, transfer);
    }

    async [Symbol.asyncDispose](): Promise<void> {
      await this.terminate();
    }
  }

  function GuestMessagePort(): never {
    throw nodeError(TypeError, 'ERR_CONSTRUCT_CALL_INVALID', 'Constructor cannot be called');
  }
  Object.defineProperty(GuestMessagePort, 'name', {
    configurable: true,
    value: 'MessagePort',
  });
  if (typeof globalThis.MessagePort === 'function') {
    GuestMessagePort.prototype = globalThis.MessagePort.prototype;
  }
  Object.defineProperty(GuestMessagePort, Symbol.hasInstance, {
    configurable: true,
    value(value: unknown): boolean {
      return (isNativeMessagePort(value) || isThreadPort(value)) && !isMovedThreadPort(value);
    },
  });
  setThreadPortConstructor(GuestMessagePort);

  function GuestMessageChannel(this: {
    port1: ReturnType<typeof createThreadMessageChannel>['port1'];
    port2: ReturnType<typeof createThreadMessageChannel>['port2'];
  }) {
    if (!new.target) {
      throw nodeError(
        TypeError,
        'ERR_CONSTRUCT_CALL_REQUIRED',
        'Cannot call constructor without `new`',
      );
    }
    const pair = createThreadMessageChannel(retain, release);
    this.port1 = pair.port1;
    this.port2 = pair.port2;
  }
  Object.defineProperty(GuestMessageChannel, 'name', {
    configurable: true,
    value: 'MessageChannel',
  });
  Object.defineProperty(GuestMessageChannel.prototype, Symbol.toStringTag, {
    configurable: true,
    enumerable: false,
    value: 'MessageChannel',
    writable: false,
  });
  const MessageChannelCtor = GuestMessageChannel as unknown as new () => {
    readonly port1: ReturnType<typeof createThreadMessageChannel>['port1'];
    readonly port2: ReturnType<typeof createThreadMessageChannel>['port2'];
  };

  const movePort = <T>(port: T, sandbox: unknown): T =>
    moveMessagePortToContext(port, sandbox, isVmContext);

  return {
    module: {
      isInternalThread: false,
      isMainThread: !context,
      MessagePort: GuestMessagePort,
      MessageChannel: MessageChannelCtor,
      BroadcastChannel: broadcastCtor,
      markAsUncloneable,
      markAsUntransferable,
      isMarkedAsUntransferable,
      moveMessagePortToContext: movePort,
      receiveMessageOnPort,
      resourceLimits: context ? { ...ownResourceLimits } : {},
      postMessageToThread,
      threadId: context?.id ?? 0,
      threadName: currentThreadName,
      locks: Reflect.get(globalThis, 'navigator')?.locks,
      SHARE_ENV,
      Worker: GuestWorker,
      parentPort: parent?.api ?? null,
      workerData,
      setEnvironmentData,
      getEnvironmentData,
    },
    ready() {
      // Unstarted parentPort buffers until guest code attaches on('message') or
      // calls start()/receiveMessageOnPort(); forcing ready here would drop early
      // messages for deferred listeners.
    },
    handleThreadMessage,
    sentCount: () => parent?.sentCount() ?? 0,
    installGlobalChannels() {
      if (!extras.installGlobals) return;
      Object.defineProperty(globalThis, 'MessageChannel', {
        configurable: true,
        writable: true,
        value: MessageChannelCtor,
      });
      if (broadcastCtor) {
        Object.defineProperty(globalThis, 'BroadcastChannel', {
          configurable: true,
          writable: true,
          value: broadcastCtor,
        });
      }
      installStructuredCloneMarks();
      installGlobalMessageEvent();
    },
  };
}
