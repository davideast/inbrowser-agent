import { fault } from './protocol';

// The per-origin preview template (`BootOptions.preview`, design §7.1 and
// decision 3). Pure: no DOM, Worker or memfs, so the Node unit tier covers it.
//
// A template is an origin with `{container}` and `{port}` placeholders, for
// example `https://{container}-{port}.preview.example.com`. It is accepted only
// when every substitution gives a distinct, potentially trustworthy http(s)
// origin that is not the host's own: the preview worker needs a secure context,
// and previews that shared an origin would share one worker and one bridge.

export interface PreviewOriginOptions {
  /** Origin template with `{container}` and `{port}`. */
  origin: string;
  /** Embedder policy on preview responses. Only 'require-corp' (decision 6). */
  embedderPolicy: 'require-corp';
}

const SAMPLE_IDS = ['00000000-0000-4000-8000-000000000000', 'ffffffff-ffff-4fff-bfff-ffffffffffff'];
const SAMPLE_PORTS = [1, 65535];

function invalidType(path: string, expected: string, value: unknown): TypeError {
  const actual =
    value === null
      ? 'null'
      : Array.isArray(value)
        ? 'Array'
        : typeof value === 'object'
          ? 'Object'
          : typeof value;
  return Object.assign(
    new TypeError(`The "${path}" argument must be ${expected}. Received type ${actual}`),
    { code: 'ERR_INVALID_ARG_TYPE' },
  );
}

function trustworthy(url: URL): boolean {
  if (url.protocol === 'https:') return true;
  const host = url.hostname;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === '[::1]'
  );
}

/** Substitutes both placeholders; returns the URL or undefined when it is not one. */
function substitute(template: string, containerId: string, port: number): URL | undefined {
  if (template.length > 1024) return;
  const value = template.replaceAll('{container}', containerId).replaceAll('{port}', String(port));
  if (value.length > 4096 || /[{}]/.test(value)) return;
  try {
    return new URL(value);
  } catch {
    return;
  }
}

/**
 * Validates `BootOptions.preview`. A wrong shape is `TypeError` /
 * `ERR_INVALID_ARG_TYPE`; a template that is not a usable preview origin is
 * `EINVAL`. Runs before any Worker or service-worker registration exists.
 */
export function parsePreviewOptions(
  value: unknown,
  hostOrigin: string,
): PreviewOriginOptions | undefined {
  if (value === undefined) return;
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw invalidType('preview', 'an object', value);
  for (const key of Object.keys(value))
    if (key !== 'origin' && key !== 'embedderPolicy')
      throw Object.assign(
        new TypeError(`Unknown preview option "${key}"; expected origin or embedderPolicy`),
        { code: 'ERR_INVALID_ARG_TYPE' },
      );
  // Checked to be a non-array object above; each field is checked below.
  const options = value as Record<string, unknown>;
  const template = options.origin;
  if (typeof template !== 'string') throw invalidType('preview.origin', 'a string', template);
  const policy = options.embedderPolicy;
  if (policy !== undefined && typeof policy !== 'string')
    throw invalidType('preview.embedderPolicy', 'a string', policy);
  if (policy !== undefined && policy !== 'require-corp')
    throw fault('EINVAL', "preview.embedderPolicy must be 'require-corp'");
  if (!template.includes('{container}') || !template.includes('{port}'))
    throw fault('EINVAL', 'preview.origin must contain {container} and {port}');
  const origins = new Set<string>();
  for (const id of SAMPLE_IDS)
    for (const port of SAMPLE_PORTS) {
      const url = substitute(template, id, port);
      if (
        !url ||
        (url.protocol !== 'http:' && url.protocol !== 'https:') ||
        url.username ||
        url.password ||
        url.href !== url.origin + '/'
      )
        throw fault('EINVAL', 'preview.origin must be an absolute http(s) origin template');
      if (url.origin === hostOrigin)
        throw fault('EINVAL', 'preview.origin must not be the host origin');
      if (!trustworthy(url))
        throw fault('EINVAL', 'preview.origin must be https or a localhost origin');
      origins.add(url.origin);
    }
  if (origins.size !== SAMPLE_IDS.length * SAMPLE_PORTS.length)
    throw fault('EINVAL', 'preview.origin must give each container and port its own origin');
  return { origin: template, embedderPolicy: 'require-corp' };
}

/** The origin (no trailing slash) serving one container's port. */
export function previewOriginFor(template: string, containerId: string, port: number): string {
  const url = substitute(template, containerId, port);
  if (!url) throw fault('EINVAL', 'Invalid preview origin');
  return url.origin;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;

export interface PreviewCommitmentInput {
  hostOrigin: string;
  containerId: string;
  port: number;
  token: string;
  template: string;
}

function exactHttpOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 1024) return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value)
      return value;
  } catch {
    return;
  }
}

/** Validates untrusted bridge/port commitment fields. */
export function parseCommitmentInput(fields: {
  hostOrigin: unknown;
  containerId: unknown;
  port: unknown;
  token: unknown;
  template: unknown;
}): PreviewCommitmentInput | undefined {
  const hostOrigin = exactHttpOrigin(fields.hostOrigin);
  if (!hostOrigin) return;
  if (typeof fields.containerId !== 'string' || !UUID_RE.test(fields.containerId)) return;
  if (
    typeof fields.port !== 'number' ||
    !Number.isInteger(fields.port) ||
    fields.port < 1 ||
    fields.port > 65535
  )
    return;
  if (typeof fields.token !== 'string' || !HEX_64_RE.test(fields.token)) return;
  if (typeof fields.template !== 'string' || fields.template.length > 1024) return;
  try {
    parsePreviewOptions({ origin: fields.template }, hostOrigin);
  } catch {
    return;
  }
  return {
    hostOrigin,
    containerId: fields.containerId,
    port: fields.port,
    token: fields.token,
    template: fields.template,
  };
}

function hex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** Fresh 32-byte lowercase hex secret for one bridge open. */
export function newPreviewSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

/**
 * Per-preview `{container}` value derived from a fresh secret bound to host,
 * container and port: a sibling port or leaked URL holder cannot forge a
 * bridge or port message whose recomputed origin matches this origin.
 */
export async function derivePreviewId(
  input: Omit<PreviewCommitmentInput, 'template'>,
): Promise<string> {
  const payload =
    'inbrowser-preview-v1\0' +
    input.hostOrigin +
    '\0' +
    input.containerId +
    '\0' +
    String(input.port) +
    '\0' +
    input.token;
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)),
  ).slice(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const h = hex(digest);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** True when `input` yields `expectedOrigin` as its preview origin. */
export async function verifyPreviewOrigin(
  input: PreviewCommitmentInput,
  expectedOrigin: string,
): Promise<boolean> {
  try {
    const previewId = await derivePreviewId(input);
    return (
      expectedOrigin.includes(previewId) &&
      previewOriginFor(input.template, previewId, input.port) === expectedOrigin
    );
  } catch {
    return false;
  }
}
