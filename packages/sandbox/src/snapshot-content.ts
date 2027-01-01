import { decodeBytes, encodeBytes } from './remote/codec.js';
import type { SandboxSnapshotEntry } from './types.js';

type SnapshotContent = Pick<SandboxSnapshotEntry, 'content' | 'encoding'>;

// Mirrors `@inbrowser/workspace`, which is an optional peer and cannot be imported here.
// `fatal` rejects bytes that text cannot represent. `ignoreBOM` keeps a leading BOM.
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Stores UTF-8 text as is and any other bytes as base64, so a snapshot stays valid JSON. */
export function encodeSnapshotContent(bytes: Uint8Array): SnapshotContent {
  try {
    return { content: strictDecoder.decode(bytes) };
  } catch {
    return { content: encodeBytes(bytes), encoding: 'base64' };
  }
}

export function decodeSnapshotContent(entry: SnapshotContent): Uint8Array {
  const content = entry.content ?? '';
  return entry.encoding === 'base64' ? decodeBytes(content) : new TextEncoder().encode(content);
}
