import type { WorkspaceSnapshotEntry } from './types.js';

type SnapshotContent = Pick<WorkspaceSnapshotEntry, 'content' | 'encoding'>;

// `fatal` rejects bytes that text cannot represent. `ignoreBOM` keeps a leading BOM.
const strictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const BASE64_CHUNK_BYTES = 0x8000;

/** Stores UTF-8 text as is and any other bytes as base64, so a snapshot stays valid JSON. */
export function encodeSnapshotContent(bytes: Uint8Array): SnapshotContent {
  try {
    return { content: strictDecoder.decode(bytes) };
  } catch {
    return { content: toBase64(bytes), encoding: 'base64' };
  }
}

export function decodeSnapshotContent(entry: SnapshotContent): Uint8Array {
  const content = entry.content ?? '';
  if (entry.encoding !== 'base64') return new TextEncoder().encode(content);
  return Uint8Array.from(atob(content), (char) => char.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_BYTES));
  }
  return btoa(binary);
}
