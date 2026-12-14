// Pure TypeScript X.509 v3 Certificate (crypto.X509Certificate) and legacy
// Netscape SPKAC (crypto.Certificate) implementation matching Node 24 semantics.
import { Buffer } from 'buffer';
import shaHash from 'sha.js';
import { invalidArgType, stringBytes, typeList, validateString, viewBytes } from './crypto-args';
import {
  type RsaPublicData,
  type TlvNode,
  bitLengthBigInt,
  bytesEqual,
  bytesToBigInt,
  decodeSpkiDer,
  oidHex,
  publicFromPrivateData,
  readBitStringBytes,
  readChildren,
  readExactTlv,
  readTlv,
  readUnsignedInteger,
  unwrapPem,
  validateRsaPublicBounds,
  wrapPem,
} from './crypto-asn1';
import {
  type KeyObject,
  type PublicKeyObject,
  createPublicKey,
  inspectKeyObjectSlot,
  isKeyObject,
} from './crypto-keys';
import {
  type ShaDigestName,
  ecdsaVerifySync,
  ed25519VerifySync,
  rsaVerifySync,
} from './crypto-rsa-sync';
import { canonicalizeIP, isIP } from './net-address';
import { invalidArgValue, validateObject } from './node-errors';

function validateBool(value: unknown, name: string): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw invalidArgType(name, 'of type boolean', value);
  }
}

function invalidNameError(): TypeError {
  return Object.assign(new TypeError('Invalid name'), { code: 'ERR_INVALID_ARG_VALUE' });
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const RDN_SHORT_NAMES: Record<string, string> = Object.assign(Object.create(null), {
  '550403': 'CN',
  '550404': 'SN',
  '550405': 'serialNumber',
  '550406': 'C',
  '550407': 'L',
  '550408': 'ST',
  '550409': 'street',
  '55040a': 'O',
  '55040b': 'OU',
  '55040c': 'title',
  '550411': 'postalCode',
  '55042a': 'GN',
  '2a864886f70d010901': 'emailAddress',
  '0992268993f22c640119': 'DC',
  '0992268993f22c640101': 'UID',
}) as Record<string, string>;

type SigInfo =
  | { family: 'rsa' | 'ecdsa'; hash: ShaDigestName }
  | { family: 'rsa-pss' }
  | { family: 'ed25519' };

const SIG_OID_INFO: Record<string, SigInfo> = Object.assign(Object.create(null), {
  '2a864886f70d010105': { family: 'rsa', hash: 'sha1' },
  '2a864886f70d01010e': { family: 'rsa', hash: 'sha224' },
  '2a864886f70d01010b': { family: 'rsa', hash: 'sha256' },
  '2a864886f70d01010c': { family: 'rsa', hash: 'sha384' },
  '2a864886f70d01010d': { family: 'rsa', hash: 'sha512' },
  '2a864886f70d01010a': { family: 'rsa-pss' },
  '2a8648ce3d0401': { family: 'ecdsa', hash: 'sha1' },
  '2a8648ce3d040301': { family: 'ecdsa', hash: 'sha224' },
  '2a8648ce3d040302': { family: 'ecdsa', hash: 'sha256' },
  '2a8648ce3d040303': { family: 'ecdsa', hash: 'sha384' },
  '2a8648ce3d040304': { family: 'ecdsa', hash: 'sha512' },
  '2b6570': { family: 'ed25519' },
}) as Record<string, SigInfo>;

const HASH_OID_MAP: Record<string, ShaDigestName> = Object.assign(Object.create(null), {
  '2b0e03021a': 'sha1',
  '608648016503040204': 'sha224',
  '608648016503040201': 'sha256',
  '608648016503040202': 'sha384',
  '608648016503040203': 'sha512',
}) as Record<string, ShaDigestName>;

const OID_MGF1 = '2a864886f70d010108';
const MAX_CERT_BYTES = 8 * 1024 * 1024;
const MAX_SPKAC_BYTES = 1024 * 1024;

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function pemNoStartLineError(): Error {
  return Object.assign(new Error('error:0480006C:PEM routines::no start line'), {
    code: 'ERR_OSSL_PEM_NO_START_LINE',
  });
}

function unshareForDecode(bytes: Uint8Array): Uint8Array {
  return bytes.buffer instanceof ArrayBuffer ? bytes : new Uint8Array(bytes);
}

function decodeLatin1(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
}

function oidBytesToDotted(bytes: Uint8Array): string {
  if (bytes.byteLength === 0 || (bytes[bytes.byteLength - 1] & 0x80) !== 0) {
    throw pemNoStartLineError();
  }
  const subs: bigint[] = [];
  let acc = 0n;
  let atStart = true;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i]!;
    if (atStart && b === 0x80) throw pemNoStartLineError();
    acc = (acc << 7n) | BigInt(b & 0x7f);
    if ((b & 0x80) === 0) {
      subs.push(acc);
      acc = 0n;
      atStart = true;
    } else {
      atStart = false;
    }
  }
  const first = subs[0]!;
  const arc0 = first < 40n ? 0n : first < 80n ? 1n : 2n;
  const arc1 = first - arc0 * 40n;
  const parts: string[] = [arc0.toString(), arc1.toString()];
  for (let i = 1; i < subs.length; i++) parts.push(subs[i]!.toString());
  return parts.join('.');
}

function decodeAsn1String(node: TlvNode): string {
  const c = node.content;
  switch (node.tag) {
    case 0x0c: // UTF8String
      return utf8FatalDecoder.decode(unshareForDecode(c));
    case 0x1e: {
      // BMPString (UCS-2 BE): surrogate code points are ill-formed in v24 d2i.
      if ((c.byteLength & 1) !== 0) throw pemNoStartLineError();
      const codes = new Array<string>(c.byteLength >>> 1);
      for (let i = 0, j = 0; i < c.byteLength; i += 2, j++) {
        const cp = (c[i]! << 8) | c[i + 1]!;
        if (cp >= 0xd800 && cp <= 0xdfff) throw pemNoStartLineError();
        codes[j] = String.fromCharCode(cp);
      }
      return codes.join('');
    }
    case 0x1c: {
      // UniversalString (UCS-4 BE)
      if ((c.byteLength & 3) !== 0) throw pemNoStartLineError();
      const codes = new Array<string>(c.byteLength >>> 2);
      for (let i = 0, j = 0; i < c.byteLength; i += 4, j++) {
        const cp = ((c[i]! << 24) | (c[i + 1]! << 16) | (c[i + 2]! << 8) | c[i + 3]!) >>> 0;
        if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw pemNoStartLineError();
        codes[j] = String.fromCodePoint(cp);
      }
      return codes.join('');
    }
    case 0x12: // NumericString
    case 0x13: // PrintableString
    case 0x14: // T61String / TeletexString (OpenSSL interprets as latin1)
    case 0x16: // IA5String
    case 0x1a: // VisibleString
      return decodeLatin1(c);
    default:
      throw pemNoStartLineError();
  }
}

function escapeDnValue(val: string): string {
  if (val.length === 0) return '';
  let out = '';
  const last = val.length - 1;
  for (let i = 0; i <= last; i++) {
    const ch = val[i]!;
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) {
      out += `\\${code.toString(16).toUpperCase().padStart(2, '0')}`;
    } else if (
      ch === '\\' ||
      ch === ',' ||
      ch === '+' ||
      ch === '"' ||
      ch === '<' ||
      ch === '>' ||
      ch === ';'
    ) {
      out += `\\${ch}`;
    } else if (ch === '#' && i === 0) {
      out += '\\#';
    } else if (ch === ' ' && (i === 0 || i === last)) {
      out += '\\ ';
    } else {
      out += ch;
    }
  }
  return out;
}

interface ParsedName {
  formatted: string;
  rfc2253: string;
  legacy: Record<string, string | string[]>;
  cnList: string[];
  emailList: string[];
  /** Canonical form per RFC 5280 / X509_NAME_cmp for checkIssued matching. */
  canonical: string;
}

function canonicalizeDnString(val: string): string {
  // Collapse ASCII whitespace per caseIgnoreMatch; fold ASCII letters only
  // (OpenSSL ossl_tolower does not fold non-ASCII).
  const collapsed = val.replace(/[\t\n\v\f\r ]+/g, ' ').replace(/^ | $/g, '');
  return collapsed.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function parseX509Name(nameNode: TlvNode): ParsedName {
  if (nameNode.tag !== 0x30) throw pemNoStartLineError();
  // Safe: Object.create(null) produces an unpolluted legacy dictionary matching Node's X509 toLegacyObject.
  const legacy = Object.create(null) as Record<string, string | string[]>;
  const lines: string[] = [];
  const rfcRdns: string[] = [];
  const cnList: string[] = [];
  const emailList: string[] = [];
  const canonRdns: string[][] = [];

  for (const rdnSet of readChildren(nameNode.content)) {
    if (rdnSet.tag !== 0x31) throw pemNoStartLineError();
    const atvs = readChildren(rdnSet.content);
    if (atvs.length === 0) throw pemNoStartLineError();
    const rdnParts: string[] = [];
    const canonAtvs: string[] = [];
    for (const atv of atvs) {
      if (atv.tag !== 0x30) throw pemNoStartLineError();
      const kv = readChildren(atv.content);
      if (kv.length !== 2 || kv[0].tag !== 0x06) throw pemNoStartLineError();
      const hex = oidHex(kv[0]);
      const key = RDN_SHORT_NAMES[hex] ?? oidBytesToDotted(kv[0].content);
      const val = decodeAsn1String(kv[1]);
      rdnParts.push(`${key}=${escapeDnValue(val)}`);
      canonAtvs.push(`${hex}=${canonicalizeDnString(val)}`);
      if (key === 'CN') cnList.push(val);
      if (key === 'emailAddress') emailList.push(val);
      const existing = legacy[key];
      if (existing === undefined) {
        legacy[key] = val;
      } else if (Array.isArray(existing)) {
        existing.push(val);
      } else {
        legacy[key] = [existing, val];
      }
    }
    lines.push(rdnParts.join(' + '));
    rfcRdns.push([...rdnParts].reverse().join('+'));
    canonAtvs.sort();
    canonRdns.push(canonAtvs);
  }
  return {
    formatted: lines.join('\n'),
    rfc2253: rfcRdns.reverse().join(','),
    legacy,
    cnList,
    emailList,
    canonical: JSON.stringify(canonRdns),
  };
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    return leap ? 29 : 28;
  }
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

function parseAsn1Time(node: TlvNode): { formatted: string; date: Date } {
  if (node.content.byteLength > 40) throw pemNoStartLineError();
  const raw = decodeLatin1(node.content);
  let year: number;
  let rest: string;
  let frac = '';
  if (node.tag === 0x17) {
    if (!/^\d{12}Z$/.test(raw)) throw pemNoStartLineError();
    const yy = Number(raw.slice(0, 2));
    year = yy >= 50 ? 1900 + yy : 2000 + yy;
    rest = raw.slice(2, 12);
  } else if (node.tag === 0x18) {
    const m = /^(\d{4})(\d{10})(\.\d+)?Z$/.exec(raw);
    if (!m) throw pemNoStartLineError();
    year = Number(m[1]);
    rest = m[2]!;
    frac = m[3] ?? '';
  } else {
    throw pemNoStartLineError();
  }
  const month = Number(rest.slice(0, 2));
  const day = Number(rest.slice(2, 4));
  const hour = Number(rest.slice(4, 6));
  const minute = Number(rest.slice(6, 8));
  const second = Number(rest.slice(8, 10));
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw pemNoStartLineError();
  }
  // Avoid Date.UTC's 0..99 -> 1900..1999 year remapping for GeneralizedTime.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (Number.isNaN(date.getTime())) throw pemNoStartLineError();
  const monthName = MONTHS[month - 1]!;
  const dayStr = day < 10 ? ` ${day}` : `${day}`;
  const hh = String(hour).padStart(2, '0');
  const mm = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');
  return {
    formatted: `${monthName} ${dayStr} ${hh}:${mm}:${ss}${frac} ${year} GMT`,
    date,
  };
}

function formatColonFingerprint(alg: 'sha1' | 'sha256' | 'sha512', der: Uint8Array): string {
  const digest = shaHash(alg)
    .update(Buffer.from(der.buffer, der.byteOffset, der.byteLength))
    .digest();
  const parts = new Array<string>(digest.length);
  for (let i = 0; i < digest.length; i++) {
    parts[i] = digest[i]!.toString(16).toUpperCase().padStart(2, '0');
  }
  return parts.join(':');
}

function formatSanIp(bytes: Uint8Array): { sanLabel: string; canonicalIp: string | undefined } {
  if (bytes.byteLength === 4) {
    const v4 = `${bytes[0]}.${bytes[1]}.${bytes[2]}.${bytes[3]}`;
    return { sanLabel: v4, canonicalIp: canonicalizeIP(v4) };
  }
  if (bytes.byteLength === 16) {
    const groups = new Array<string>(8);
    for (let i = 0; i < 8; i++) {
      const word = (bytes[i * 2]! << 8) | bytes[i * 2 + 1]!;
      groups[i] = word.toString(16).toUpperCase();
    }
    const fullHex = groups.join(':');
    return { sanLabel: fullHex, canonicalIp: canonicalizeIP(fullHex) };
  }
  return { sanLabel: `<invalid length=${bytes.byteLength}>`, canonicalIp: undefined };
}

function escapeAltValue(s: string): string {
  let needsQuote = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c >= 0x7f || c === 0x22 || c === 0x2c || c === 0x5c) {
      needsQuote = true;
      break;
    }
  }
  if (!needsQuote) return s;
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22) out += '\\"';
    else if (c === 0x5c) out += '\\\\';
    else if (c < 0x20 || c >= 0x7f || c === 0x2c) {
      out += `\\u${c.toString(16).padStart(4, '0')}`;
    } else {
      out += s[i]!;
    }
  }
  return `${out}"`;
}

interface ParsedGeneralName {
  kind: 'dns' | 'email' | 'uri' | 'ip' | 'dirname' | 'other';
  prefix: string;
  formatted: string;
  /** Unescaped text (for uri/email/dns raw IA5 bytes decoded as latin1). */
  rawText: string;
  rawBytes?: Uint8Array;
  canonicalIp?: string;
  canonicalDirName?: string;
}

function parseGeneralName(gn: TlvNode): ParsedGeneralName {
  if (gn.tag === 0x82) {
    const s = decodeLatin1(gn.content);
    return {
      kind: 'dns',
      prefix: 'DNS',
      formatted: `DNS:${escapeAltValue(s)}`,
      rawText: s,
      rawBytes: Uint8Array.from(gn.content),
    };
  }
  if (gn.tag === 0x81) {
    const s = decodeLatin1(gn.content);
    return {
      kind: 'email',
      prefix: 'email',
      formatted: `email:${escapeAltValue(s)}`,
      rawText: s,
      rawBytes: Uint8Array.from(gn.content),
    };
  }
  if (gn.tag === 0x86) {
    const s = decodeLatin1(gn.content);
    return { kind: 'uri', prefix: 'URI', formatted: `URI:${escapeAltValue(s)}`, rawText: s };
  }
  if (gn.tag === 0x87) {
    const { sanLabel, canonicalIp } = formatSanIp(gn.content);
    return {
      kind: 'ip',
      prefix: 'IP Address',
      formatted: `IP Address:${sanLabel}`,
      rawText: sanLabel,
      canonicalIp,
    };
  }
  if (gn.tag === 0xa4) {
    const inner = readExactTlv(gn.content, 0x30);
    const parsed = parseX509Name(inner);
    return {
      kind: 'dirname',
      prefix: 'DirName',
      formatted: `DirName:${escapeAltValue(parsed.rfc2253)}`,
      rawText: parsed.rfc2253,
      canonicalDirName: parsed.canonical,
    };
  }
  if (gn.tag === 0x88) {
    const dotted = oidBytesToDotted(gn.content);
    return {
      kind: 'other',
      prefix: 'Registered ID',
      formatted: `Registered ID:${dotted}`,
      rawText: dotted,
    };
  }
  if (gn.tag === 0xa0) {
    readChildren(gn.content);
    return {
      kind: 'other',
      prefix: 'othername',
      formatted: 'othername:<unsupported>',
      rawText: '<unsupported>',
    };
  }
  if (gn.tag === 0xa3) {
    return {
      kind: 'other',
      prefix: 'X400Name',
      formatted: 'X400Name:<unsupported>',
      rawText: '<unsupported>',
    };
  }
  if (gn.tag === 0xa5) {
    readChildren(gn.content);
    return {
      kind: 'other',
      prefix: 'EdiPartyName',
      formatted: 'EdiPartyName:<unsupported>',
      rawText: '<unsupported>',
    };
  }
  throw pemNoStartLineError();
}

const CERT_PEM_LABELS: ReadonlySet<string> = new Set([
  'CERTIFICATE',
  'X509 CERTIFICATE',
  'TRUSTED CERTIFICATE',
]);

function unwrapCertInputToDer(input: unknown): { der: Buffer; allowTrailing: boolean } {
  const x509InputTypes = typeList(['string'], ['Buffer', 'TypedArray', 'DataView']);
  let asText: string | undefined;
  let bytes: Uint8Array | undefined;
  if (typeof input === 'string') {
    if (input.length > MAX_CERT_BYTES * 2) throw pemNoStartLineError();
    asText = input;
  } else if (ArrayBuffer.isView(input)) {
    bytes = viewBytes(input) ?? new Uint8Array(0);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_CERT_BYTES * 2) {
      throw pemNoStartLineError();
    }
    // If it starts with 0x30 it could be DER or text prefixed with '0' before a PEM.
    if (bytes[0] === 0x30) {
      let validDerStart = false;
      try {
        const node = readTlv(bytes, 0);
        if (node.tag === 0x30 && node.next <= MAX_CERT_BYTES) {
          // Probe that content itself opens with a tbs SEQUENCE to distinguish from '0...-----BEGIN'.
          const inner = readTlv(node.content, 0);
          validDerStart = inner.tag === 0x30;
          if (validDerStart) {
            return { der: Buffer.from(bytes.subarray(0, node.next)), allowTrailing: false };
          }
        }
      } catch {
        validDerStart = false;
      }
      if (!validDerStart) {
        asText = new TextDecoder('utf-8', { fatal: false }).decode(unshareForDecode(bytes));
      }
    } else {
      asText = new TextDecoder('utf-8', { fatal: false }).decode(unshareForDecode(bytes));
    }
  } else {
    throw invalidArgType('buffer', x509InputTypes, input);
  }

  if (asText === undefined) throw pemNoStartLineError();
  try {
    const { label, der } = unwrapPem(asText, CERT_PEM_LABELS);
    if (der.byteLength > MAX_CERT_BYTES) throw pemNoStartLineError();
    if (label === 'TRUSTED CERTIFICATE') {
      // Trusted certs append aux trust settings after the standard cert DER.
      const node = readTlv(der, 0);
      if (node.tag !== 0x30) throw pemNoStartLineError();
      return { der: Buffer.from(der.subarray(0, node.next)), allowTrailing: false };
    }
    return { der: Buffer.from(der), allowTrailing: false };
  } catch {
    throw pemNoStartLineError();
  }
}

function hasNullOrMissing(items: TlvNode[]): boolean {
  return (
    items.length === 1 ||
    (items.length === 2 && items[1].tag === 0x05 && items[1].content.byteLength === 0)
  );
}

function parseHashAlgId(content: Uint8Array): ShaDigestName | undefined {
  const seq = readExactTlv(content, 0x30);
  const items = readChildren(seq.content);
  if (!hasNullOrMissing(items) || items[0].tag !== 0x06) return undefined;
  return HASH_OID_MAP[oidHex(items[0])];
}

function verifyAsn1Signature(
  algSeqContent: Uint8Array,
  payloadBytes: Uint8Array,
  sigBytes: Uint8Array,
  pubKeyObj: KeyObject,
): boolean {
  try {
    const algItems = readChildren(algSeqContent);
    if (algItems.length < 1 || algItems[0].tag !== 0x06) return false;
    const info = SIG_OID_INFO[oidHex(algItems[0])];
    if (!info) return false;

    const inspected = inspectKeyObjectSlot(pubKeyObj);
    const pub =
      inspected.publicData ??
      (inspected.privateData
        ? publicFromPrivateData(inspected.privateData)
        : inspected.pairedPublicData);
    if (!pub) return false;

    if (info.family === 'ed25519') {
      if (!hasNullOrMissing(algItems) || pub.kind !== 'ed25519') return false;
      return ed25519VerifySync(pub.x, payloadBytes, sigBytes);
    }

    if (info.family === 'ecdsa') {
      if (!hasNullOrMissing(algItems) || pub.kind !== 'ec') return false;
      const digest = shaHash(info.hash)
        .update(Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength))
        .digest();
      return ecdsaVerifySync(pub.namedCurve, pub.x, pub.y, digest, sigBytes, 'der');
    }

    if (info.family === 'rsa') {
      if (!hasNullOrMissing(algItems) || pub.kind !== 'rsa') return false;
      if (!validateRsaPublicBounds(pub.n, pub.e)) return false;
      const digest = shaHash(info.hash)
        .update(Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength))
        .digest();
      return rsaVerifySync(pub, info.hash, digest, sigBytes, 1);
    }

    // rsa-pss: require SEQUENCE params present and ordered.
    if (pub.kind !== 'rsa' && pub.kind !== 'rsa-pss') return false;
    if (!validateRsaPublicBounds(pub.n, pub.e)) return false;
    if (algItems.length !== 2 || algItems[1].tag !== 0x30) return false;
    let hashName: ShaDigestName = 'sha1';
    let mgf1Name: ShaDigestName = 'sha1';
    let saltLen = 20;
    let lastTag = -1;
    for (const field of readChildren(algItems[1].content)) {
      if (field.tag < 0xa0 || field.tag > 0xa3 || field.tag <= lastTag) return false;
      lastTag = field.tag;
      if (field.tag === 0xa0) {
        const mapped = parseHashAlgId(field.content);
        if (!mapped) return false;
        hashName = mapped;
      } else if (field.tag === 0xa1) {
        const ms = readExactTlv(field.content, 0x30);
        const mc = readChildren(ms.content);
        if (
          mc.length !== 2 ||
          mc[0].tag !== 0x06 ||
          oidHex(mc[0]) !== OID_MGF1 ||
          mc[1].tag !== 0x30
        ) {
          return false;
        }
        const inner = readChildren(mc[1].content);
        if (!hasNullOrMissing(inner) || inner[0].tag !== 0x06) return false;
        const mapped = HASH_OID_MAP[oidHex(inner[0])];
        if (!mapped) return false;
        mgf1Name = mapped;
      } else if (field.tag === 0xa2) {
        const big = readUnsignedInteger(readExactTlv(field.content, 0x02));
        if (big > 0x7fffffffn) return false;
        saltLen = Number(big);
      } else {
        if (readUnsignedInteger(readExactTlv(field.content, 0x02)) !== 1n) return false;
      }
    }
    if (pub.kind === 'rsa-pss' && pub.pss) {
      if (pub.pss.hashAlgorithm !== hashName || pub.pss.mgf1HashAlgorithm !== mgf1Name) {
        return false;
      }
      if (saltLen < pub.pss.saltLength) return false;
    }
    const digest = shaHash(hashName)
      .update(Buffer.from(payloadBytes.buffer, payloadBytes.byteOffset, payloadBytes.byteLength))
      .digest();
    const emLen = Math.ceil((bitLengthBigInt(pub.n) - 1) / 8);
    if (saltLen > emLen - digest.length - 2) return false;
    // Construct an rsa-pss pub with signature mgf1/salt so rsaVerify honors mgf1 != hashName.
    const pssPub: RsaPublicData = {
      kind: 'rsa-pss',
      n: pub.n,
      e: pub.e,
      pss: { hashAlgorithm: hashName, mgf1HashAlgorithm: mgf1Name, saltLength: saltLen },
    };
    return rsaVerifySync(pssPub, hashName, digest, sigBytes, 6, saltLen);
  } catch {
    return false;
  }
}

function parseSerial(content: Uint8Array): { formatted: string; value: bigint } {
  if (content.byteLength === 0) throw pemNoStartLineError();
  const neg = (content[0]! & 0x80) !== 0;
  if (content.byteLength > 1) {
    if (content[0] === 0 && (content[1]! & 0x80) === 0) throw pemNoStartLineError();
    if (content[0] === 0xff && (content[1]! & 0x80) !== 0) throw pemNoStartLineError();
  }
  const unsigned = bytesToBigInt(content);
  if (unsigned === 0n) return { formatted: '0', value: 0n };
  const mag = neg ? (1n << BigInt(content.byteLength * 8)) - unsigned : unsigned;
  let hex = mag.toString(16).toUpperCase();
  if ((hex.length & 1) !== 0) hex = `0${hex}`;
  return { formatted: neg ? `-${hex}` : hex, value: neg ? -mag : mag };
}

interface ParsedX509Data {
  raw: Buffer;
  tbsRaw: Uint8Array;
  tbsSigAlgRaw: Uint8Array;
  sigAlgRaw: Uint8Array;
  sigAlgContent: Uint8Array;
  sigBytes: Uint8Array;
  serialNumber: string;
  serialValue: bigint;
  issuer: string;
  issuerCanonical: string;
  issuerLegacy: Record<string, string | string[]>;
  subject: string;
  subjectCanonical: string;
  subjectLegacy: Record<string, string | string[]>;
  subjectCnList: string[];
  subjectEmailList: string[];
  validFrom: string;
  validTo: string;
  validFromDate: Date;
  validToDate: Date;
  spkiDer: Buffer;
  ca: boolean;
  kuPresent: boolean;
  kuCertSign: boolean;
  ski: Uint8Array | undefined;
  akiKeyId: Uint8Array | undefined;
  akiDirNames: string[] | undefined;
  akiSerial: bigint | undefined;
  subjectAltName: string | undefined;
  dnsAltBytes: Uint8Array[];
  emailAltBytes: Uint8Array[];
  ipAltCanonical: string[];
  infoAccess: string | undefined;
  infoAccessLegacy: Record<string, string[]> | undefined;
  keyUsage: string[] | undefined;
  publicKeyCache?: PublicKeyObject;
}

function parseX509Der(rawDer: Buffer): ParsedX509Data {
  try {
    return parseX509DerInner(rawDer);
  } catch {
    throw pemNoStartLineError();
  }
}

function parseX509DerInner(rawDer: Buffer): ParsedX509Data {
  const outer = readExactTlv(rawDer, 0x30);
  const topOffsets: Array<{ start: number; end: number; node: TlvNode }> = [];
  let cursor = 0;
  const outerHeaderLen = rawDer.byteLength - outer.content.byteLength;
  while (cursor < outer.content.byteLength) {
    const start = outerHeaderLen + cursor;
    const child = readTlv(outer.content, cursor);
    topOffsets.push({ start, end: outerHeaderLen + child.next, node: child });
    cursor = child.next;
  }
  if (
    topOffsets.length !== 3 ||
    topOffsets[0].node.tag !== 0x30 ||
    topOffsets[1].node.tag !== 0x30 ||
    topOffsets[2].node.tag !== 0x03
  ) {
    throw pemNoStartLineError();
  }
  const tbsEnd = topOffsets[0].end;
  const tbsRaw = rawDer.subarray(topOffsets[0].start, tbsEnd);
  const sigAlgRaw = rawDer.subarray(topOffsets[1].start, topOffsets[1].end);
  const sigAlgContent = topOffsets[1].node.content;
  // Sanity-check outer algorithm identifier structure.
  const outerAlgItems = readChildren(sigAlgContent);
  if (outerAlgItems.length < 1 || outerAlgItems.length > 2) throw pemNoStartLineError();
  oidHex(outerAlgItems[0]);
  const sigBytes = readBitStringBytes(topOffsets[2].node);

  const tbsContent = topOffsets[0].node.content;
  const tbsBaseOffset = tbsEnd - tbsContent.byteLength;
  const tbsItems: Array<{ rawSlice: Uint8Array; node: TlvNode }> = [];
  let tCursor = 0;
  while (tCursor < tbsContent.byteLength) {
    const child = readTlv(tbsContent, tCursor);
    const rawSlice = rawDer.subarray(tbsBaseOffset + tCursor, tbsBaseOffset + child.next);
    tbsItems.push({ rawSlice, node: child });
    tCursor = child.next;
  }

  let idx = 0;
  let version = 0;
  if (idx < tbsItems.length && tbsItems[idx].node.tag === 0xa0) {
    const vNode = readExactTlv(tbsItems[idx].node.content, 0x02);
    const vBig = readUnsignedInteger(vNode);
    if (vBig > 2n) throw pemNoStartLineError();
    version = Number(vBig);
    idx++;
  }
  if (tbsItems.length - idx < 6) throw pemNoStartLineError();

  const serialNode = tbsItems[idx++].node;
  if (serialNode.tag !== 0x02 || serialNode.content.byteLength > 256) throw pemNoStartLineError();
  const serial = parseSerial(serialNode.content);

  const tbsSigEntry = tbsItems[idx++];
  if (tbsSigEntry.node.tag !== 0x30) throw pemNoStartLineError();
  const innerAlgItems = readChildren(tbsSigEntry.node.content);
  if (innerAlgItems.length < 1 || innerAlgItems.length > 2) throw pemNoStartLineError();
  oidHex(innerAlgItems[0]);

  const issuerParsed = parseX509Name(tbsItems[idx++].node);

  const validityNode = tbsItems[idx++].node;
  if (validityNode.tag !== 0x30) throw pemNoStartLineError();
  const valKids = readChildren(validityNode.content);
  if (valKids.length !== 2) throw pemNoStartLineError();
  const fromParsed = parseAsn1Time(valKids[0]);
  const toParsed = parseAsn1Time(valKids[1]);

  const subjectParsed = parseX509Name(tbsItems[idx++].node);

  const spkiEntry = tbsItems[idx++];
  if (spkiEntry.node.tag !== 0x30) throw pemNoStartLineError();
  const spkiKids = readChildren(spkiEntry.node.content);
  if (spkiKids.length !== 2 || spkiKids[0].tag !== 0x30 || spkiKids[1].tag !== 0x03) {
    throw pemNoStartLineError();
  }
  const spkiAlgKids = readChildren(spkiKids[0].content);
  if (spkiAlgKids.length < 1 || spkiAlgKids.length > 2) throw pemNoStartLineError();
  oidHex(spkiAlgKids[0]);
  readBitStringBytes(spkiKids[1]);
  const spkiDer = Buffer.from(spkiEntry.rawSlice);

  let bcCa = false;
  let kuPresent = false;
  let kuCertSign = false;
  let ski: Uint8Array | undefined;
  let akiKeyId: Uint8Array | undefined;
  let akiDirNames: string[] | undefined;
  let akiSerial: bigint | undefined;
  let subjectAltName: string | undefined;
  const dnsAltBytes: Uint8Array[] = [];
  const emailAltBytes: Uint8Array[] = [];
  const ipAltCanonical: string[] = [];
  let infoAccess: string | undefined;
  let infoAccessLegacy: Record<string, string[]> | undefined;
  let keyUsage: string[] | undefined;

  let lastOpt = 0xa0;
  while (idx < tbsItems.length) {
    const extWrapper = tbsItems[idx++].node;
    const t = extWrapper.tag;
    // issuerUniqueID [1] IMPLICIT, subjectUniqueID [2] IMPLICIT, extensions [3] EXPLICIT
    if ((t === 0x81 || t === 0x82) && version >= 1 && (t | 0x20) > lastOpt) {
      if (extWrapper.content.byteLength < 1 || extWrapper.content[0]! > 7) {
        throw pemNoStartLineError();
      }
      lastOpt = t | 0x20;
      continue;
    }
    if (t !== 0xa3 || t <= lastOpt || version < 2) throw pemNoStartLineError();
    lastOpt = t;

    const extSeq = readExactTlv(extWrapper.content, 0x30);
    const seenExts = new Set<string>();
    for (const extNode of readChildren(extSeq.content)) {
      if (extNode.tag !== 0x30) throw pemNoStartLineError();
      const extFields = readChildren(extNode.content);
      if (extFields.length !== 2 && extFields.length !== 3) throw pemNoStartLineError();
      const extOid = oidHex(extFields[0]);
      if (seenExts.has(extOid)) throw pemNoStartLineError();
      seenExts.add(extOid);
      if (extFields.length === 3) {
        if (extFields[1].tag !== 0x01 || extFields[1].content.byteLength !== 1) {
          throw pemNoStartLineError();
        }
      }
      const valNode = extFields[extFields.length - 1]!;
      if (valNode.tag !== 0x04) throw pemNoStartLineError();

      if (extOid === '551d13') {
        const bcSeq = readExactTlv(valNode.content, 0x30);
        const bcKids = readChildren(bcSeq.content);
        let bi = 0;
        if (bi < bcKids.length && bcKids[bi].tag === 0x01) {
          if (bcKids[bi].content.byteLength !== 1) throw pemNoStartLineError();
          bcCa = bcKids[bi].content[0] !== 0;
          bi++;
        }
        if (bi < bcKids.length && bcKids[bi].tag === 0x02) {
          readUnsignedInteger(bcKids[bi]);
          bi++;
        }
        if (bi !== bcKids.length) throw pemNoStartLineError();
      } else if (extOid === '551d0f') {
        const bs = readExactTlv(valNode.content, 0x03);
        if (bs.content.byteLength < 1) throw pemNoStartLineError();
        const unused = bs.content[0]!;
        if (unused > 7 || (bs.content.byteLength === 1 && unused !== 0)) {
          throw pemNoStartLineError();
        }
        if (unused > 0) {
          const lastByte = bs.content[bs.content.byteLength - 1]!;
          if ((lastByte & ((1 << unused) - 1)) !== 0) throw pemNoStartLineError();
        }
        kuPresent = true;
        kuCertSign = bs.content.byteLength >= 2 && (bs.content[1]! & 0x04) !== 0;
      } else if (extOid === '551d0e') {
        ski = Uint8Array.from(readExactTlv(valNode.content, 0x04).content);
      } else if (extOid === '551d23') {
        const akiSeq = readExactTlv(valNode.content, 0x30);
        let lastAki = -1;
        for (const af of readChildren(akiSeq.content)) {
          const ord = af.tag === 0x80 ? 0 : af.tag === 0xa1 ? 1 : af.tag === 0x82 ? 2 : -1;
          if (ord === -1 || ord <= lastAki) throw pemNoStartLineError();
          lastAki = ord;
          if (af.tag === 0x80) {
            akiKeyId = Uint8Array.from(af.content);
          } else if (af.tag === 0xa1) {
            const gns = readChildren(af.content);
            if (gns.length === 0) throw pemNoStartLineError();
            akiDirNames = [];
            for (const gn of gns) {
              const pg = parseGeneralName(gn);
              if (pg.kind === 'dirname' && pg.canonicalDirName !== undefined) {
                akiDirNames.push(pg.canonicalDirName);
              }
            }
          } else {
            if (af.content.byteLength > 256) throw pemNoStartLineError();
            akiSerial = parseSerial(af.content).value;
          }
        }
      } else if (extOid === '551d11') {
        const sanSeq = readExactTlv(valNode.content, 0x30);
        const gns = readChildren(sanSeq.content);
        if (gns.length === 0) throw pemNoStartLineError();
        const sanEntries: string[] = [];
        for (const gn of gns) {
          const parsedGn = parseGeneralName(gn);
          sanEntries.push(parsedGn.formatted);
          if (parsedGn.kind === 'dns' && parsedGn.rawBytes) dnsAltBytes.push(parsedGn.rawBytes);
          else if (parsedGn.kind === 'email' && parsedGn.rawBytes) {
            emailAltBytes.push(parsedGn.rawBytes);
          } else if (parsedGn.kind === 'ip' && parsedGn.canonicalIp !== undefined) {
            ipAltCanonical.push(parsedGn.canonicalIp);
          }
        }
        subjectAltName = sanEntries.join(', ');
      } else if (extOid === '551d25') {
        const ekuSeq = readExactTlv(valNode.content, 0x30);
        const kps = readChildren(ekuSeq.content);
        if (kps.length === 0) throw pemNoStartLineError();
        keyUsage = [];
        for (const kp of kps) {
          if (kp.tag !== 0x06) throw pemNoStartLineError();
          keyUsage.push(oidBytesToDotted(kp.content));
        }
      } else if (extOid === '2b06010505070101') {
        const aiaSeq = readExactTlv(valNode.content, 0x30);
        const ads = readChildren(aiaSeq.content);
        if (ads.length === 0) throw pemNoStartLineError();
        const aiaLines: string[] = [];
        // Safe: Object.create(null) builds an unpolluted dictionary for legacy infoAccess.
        const legacyMap = Object.create(null) as Record<string, string[]>;
        for (const ad of ads) {
          if (ad.tag !== 0x30) throw pemNoStartLineError();
          const adKids = readChildren(ad.content);
          if (adKids.length !== 2 || adKids[0].tag !== 0x06) throw pemNoStartLineError();
          const methodHex = oidHex(adKids[0]);
          const methodLabel =
            methodHex === '2b06010505073001'
              ? 'OCSP'
              : methodHex === '2b06010505073002'
                ? 'CA Issuers'
                : oidBytesToDotted(adKids[0].content);
          const loc = parseGeneralName(adKids[1]);
          aiaLines.push(`${methodLabel} - ${loc.formatted}`);
          const legacyKey = `${methodLabel} - ${loc.prefix}`;
          if (!legacyMap[legacyKey]) legacyMap[legacyKey] = [];
          legacyMap[legacyKey].push(loc.rawText);
        }
        infoAccess = aiaLines.join('\n');
        infoAccessLegacy = legacyMap;
      }
    }
  }

  // OpenSSL 3.5 X509_check_ca / cert.ca requires BC cA:TRUE and KU to not forbid keyCertSign.
  const ca = bcCa && (!kuPresent || kuCertSign);

  return {
    raw: rawDer,
    tbsRaw,
    tbsSigAlgRaw: tbsSigEntry.rawSlice,
    sigAlgRaw,
    sigAlgContent,
    sigBytes,
    serialNumber: serial.formatted,
    serialValue: serial.value,
    issuer: issuerParsed.formatted,
    issuerCanonical: issuerParsed.canonical,
    issuerLegacy: issuerParsed.legacy,
    subject: subjectParsed.formatted,
    subjectCanonical: subjectParsed.canonical,
    subjectLegacy: subjectParsed.legacy,
    subjectCnList: subjectParsed.cnList,
    subjectEmailList: subjectParsed.emailList,
    validFrom: fromParsed.formatted,
    validTo: toParsed.formatted,
    validFromDate: fromParsed.date,
    validToDate: toParsed.date,
    spkiDer,
    ca,
    kuPresent,
    kuCertSign,
    ski,
    akiKeyId,
    akiDirNames,
    akiSerial,
    subjectAltName,
    dnsAltBytes,
    emailAltBytes,
    ipAltCanonical,
    infoAccess,
    infoAccessLegacy,
    keyUsage,
  };
}

// --- Host / Email / IP matching per OpenSSL X509_check_host ---

interface CheckOptions {
  subject: 'default' | 'always' | 'never';
  wildcards: boolean;
  partialWildcards: boolean;
  multiLabelWildcards: boolean;
  singleLabelSubdomains: boolean;
}

function parseCheckOptions(options: unknown): CheckOptions {
  let subject: 'default' | 'always' | 'never' = 'default';
  let wildcards = true;
  let partialWildcards = true;
  let multiLabelWildcards = false;
  let singleLabelSubdomains = false;

  if (options !== undefined) {
    validateObject(options, 'options');
    if (options.subject !== undefined) {
      if (
        options.subject !== 'default' &&
        options.subject !== 'always' &&
        options.subject !== 'never'
      ) {
        throw invalidArgValue('options.subject', options.subject);
      }
      subject = options.subject;
    }
    if (options.wildcards !== undefined) {
      validateBool(options.wildcards, 'options.wildcards');
      wildcards = options.wildcards;
    }
    if (options.partialWildcards !== undefined) {
      validateBool(options.partialWildcards, 'options.partialWildcards');
      partialWildcards = options.partialWildcards;
    }
    if (options.multiLabelWildcards !== undefined) {
      validateBool(options.multiLabelWildcards, 'options.multiLabelWildcards');
      multiLabelWildcards = options.multiLabelWildcards;
    }
    if (options.singleLabelSubdomains !== undefined) {
      validateBool(options.singleLabelSubdomains, 'options.singleLabelSubdomains');
      singleLabelSubdomains = options.singleLabelSubdomains;
    }
  }
  return { subject, wildcards, partialWildcards, multiLabelWildcards, singleLabelSubdomains };
}

function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function bytesHasNul(b: Uint8Array): boolean {
  for (let i = 0; i < b.byteLength; i++) if (b[i] === 0) return true;
  return false;
}

function asciiNoCaseEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    let x = a[i]!;
    let y = b[i]!;
    if (x >= 0x41 && x <= 0x5a) x += 32;
    if (y >= 0x41 && y <= 0x5a) y += 32;
    if (x !== y) return false;
  }
  return true;
}

const VALID_HOST_RE = /^[A-Za-z0-9.-]+$/;
const VALID_PAT_CHARS_RE = /^[A-Za-z0-9.*-]+$/;
const VALID_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function findValidStar(pattern: string, partial: boolean): number {
  if (!VALID_PAT_CHARS_RE.test(pattern)) return -1;
  const star = pattern.indexOf('*');
  if (star === -1 || pattern.indexOf('*', star + 1) !== -1) return -1;
  const labels = pattern.split('.');
  // OpenSSL 3.5 rejects <= 2 label wildcard patterns even with singleLabelSubdomains.
  if (labels.length < 3) return -1;
  const first = labels[0]!;
  if (!first.includes('*')) return -1;
  if (first !== '*') {
    if (!partial) return -1;
    if (first.startsWith('*')) {
      const rest = first.slice(1);
      if (rest.endsWith('-') || !/^[A-Za-z0-9-]+$/.test(rest)) return -1;
    } else if (first.endsWith('*')) {
      const pre = first.slice(0, -1);
      if (!VALID_LABEL_RE.test(pre) || asciiLower(pre).startsWith('xn--')) return -1;
    } else {
      return -1;
    }
  }
  for (let i = 1; i < labels.length; i++) {
    if (!VALID_LABEL_RE.test(labels[i]!)) return -1;
  }
  return star;
}

function matchDnsBytes(
  hostStr: string,
  hostBytes: Uint8Array,
  hostIsValidDomain: boolean,
  patBytes: Uint8Array,
  opts: CheckOptions,
): boolean {
  if (patBytes.byteLength === 0 || bytesHasNul(patBytes)) return false;
  if (opts.wildcards && hostIsValidDomain) {
    // Pattern is only a valid wildcard when pure ASCII.
    let allAscii = true;
    for (let i = 0; i < patBytes.byteLength; i++) {
      if (patBytes[i]! >= 0x80) {
        allAscii = false;
        break;
      }
    }
    if (allAscii) {
      const pat = decodeLatin1(patBytes);
      const star = findValidStar(pat, opts.partialWildcards);
      if (star !== -1) {
        const lh = asciiLower(hostStr);
        const lp = asciiLower(pat);
        const pre = lp.slice(0, star);
        const suf = lp.slice(star + 1);
        if (lh.length < pre.length + suf.length) return false;
        if (!lh.startsWith(pre) || !lh.endsWith(suf)) return false;
        const mid = lh.slice(pre.length, lh.length - suf.length);
        if (mid.includes('.')) {
          if (!opts.multiLabelWildcards || pre.length !== 0 || lp[star + 1] !== '.') return false;
          if (mid.startsWith('.')) return false;
        }
        return true;
      }
    }
  }
  return asciiNoCaseEqualBytes(hostBytes, patBytes);
}

function lastAt(b: Uint8Array): number {
  for (let i = b.byteLength - 1; i >= 0; i--) if (b[i] === 0x40) return i;
  return -1;
}

function matchEmailBytes(target: Uint8Array, tAt: number, cand: Uint8Array): boolean {
  if (cand.byteLength !== target.byteLength || cand.byteLength === 0 || bytesHasNul(cand)) {
    return false;
  }
  const cAt = lastAt(cand);
  if (cAt !== tAt) return false;
  const caseLimit = tAt === -1 ? target.byteLength : tAt;
  for (let i = 0; i < caseLimit; i++) if (target[i] !== cand[i]) return false;
  for (let i = caseLimit; i < target.byteLength; i++) {
    let x = target[i]!;
    let y = cand[i]!;
    if (x >= 0x41 && x <= 0x5a) x += 32;
    if (y >= 0x41 && y <= 0x5a) y += 32;
    if (x !== y) return false;
  }
  return true;
}

const x509Slots = new WeakMap<object, ParsedX509Data>();

function requireX509Slot(self: unknown): ParsedX509Data {
  const slot = typeof self === 'object' && self !== null ? x509Slots.get(self) : undefined;
  if (!slot) {
    throw Object.assign(new TypeError('Value of "this" must be of type X509Certificate'), {
      code: 'ERR_INVALID_THIS',
    });
  }
  return slot;
}

const EC_NIST_NAMES: Record<string, string> = {
  prime256v1: 'P-256',
  secp384r1: 'P-384',
  secp521r1: 'P-521',
};

const EC_BITS: Record<string, number> = {
  prime256v1: 256,
  secp256k1: 256,
  secp384r1: 384,
  secp521r1: 521,
};

function cloneLegacyName(
  src: Record<string, string | string[]>,
): Record<string, string | string[]> {
  // Safe: Object.create(null) creates null-prototype subject/issuer dictionaries matching Node.
  const dst = Object.create(null) as Record<string, string | string[]>;
  for (const [k, v] of Object.entries(src)) {
    dst[k] = Array.isArray(v) ? [...v] : v;
  }
  return dst;
}

export class X509Certificate {
  constructor(buffer: string | ArrayBufferView) {
    const { der } = unwrapCertInputToDer(buffer);
    const parsed = parseX509Der(der);
    x509Slots.set(this, parsed);
  }

  get subject(): string {
    return requireX509Slot(this).subject;
  }

  get subjectAltName(): string | undefined {
    return requireX509Slot(this).subjectAltName;
  }

  get issuer(): string {
    return requireX509Slot(this).issuer;
  }

  get issuerCertificate(): undefined {
    requireX509Slot(this);
    return undefined;
  }

  get infoAccess(): string | undefined {
    return requireX509Slot(this).infoAccess;
  }

  get validFrom(): string {
    return requireX509Slot(this).validFrom;
  }

  get validTo(): string {
    return requireX509Slot(this).validTo;
  }

  get validFromDate(): Date {
    return new Date(requireX509Slot(this).validFromDate.getTime());
  }

  get validToDate(): Date {
    return new Date(requireX509Slot(this).validToDate.getTime());
  }

  get fingerprint(): string {
    return formatColonFingerprint('sha1', requireX509Slot(this).raw);
  }

  get fingerprint256(): string {
    return formatColonFingerprint('sha256', requireX509Slot(this).raw);
  }

  get fingerprint512(): string {
    return formatColonFingerprint('sha512', requireX509Slot(this).raw);
  }

  get keyUsage(): string[] | undefined {
    const ku = requireX509Slot(this).keyUsage;
    return ku ? [...ku] : undefined;
  }

  get serialNumber(): string {
    return requireX509Slot(this).serialNumber;
  }

  get raw(): Buffer {
    return Buffer.from(requireX509Slot(this).raw);
  }

  get publicKey(): PublicKeyObject {
    const slot = requireX509Slot(this);
    if (!slot.publicKeyCache) {
      slot.publicKeyCache = createPublicKey({
        key: slot.spkiDer,
        format: 'der',
        type: 'spki',
      });
    }
    return slot.publicKeyCache;
  }

  get ca(): boolean {
    return requireX509Slot(this).ca;
  }

  toString(): string {
    return wrapPem('CERTIFICATE', requireX509Slot(this).raw);
  }

  toJSON(): string {
    return this.toString();
  }

  checkHost(name: string, options?: unknown): string | undefined {
    const slot = requireX509Slot(this);
    validateString(name, 'name');
    const opts = parseCheckOptions(options);
    if (name.includes('\0')) throw invalidNameError();
    if (name.length === 0) return undefined;
    const hostBytes = Buffer.from(name, 'utf8');
    const hostValid = VALID_HOST_RE.test(name);
    for (const dns of slot.dnsAltBytes) {
      if (matchDnsBytes(name, hostBytes, hostValid, dns, opts)) return decodeLatin1(dns);
    }
    if (
      opts.subject === 'always' ||
      (opts.subject === 'default' && slot.dnsAltBytes.length === 0)
    ) {
      for (const cn of slot.subjectCnList) {
        const cb = Buffer.from(cn, 'utf8');
        if (matchDnsBytes(name, hostBytes, hostValid, cb, opts)) return decodeLatin1(cb);
      }
    }
    return undefined;
  }

  checkEmail(email: string, options?: unknown): string | undefined {
    const slot = requireX509Slot(this);
    validateString(email, 'email');
    const opts = parseCheckOptions(options);
    if (email.includes('\0')) throw invalidNameError();
    if (email.length === 0) return undefined;
    const target = Buffer.from(email, 'utf8');
    const tAt = lastAt(target);
    for (const em of slot.emailAltBytes) {
      if (matchEmailBytes(target, tAt, em)) return email;
    }
    if (
      opts.subject === 'always' ||
      (opts.subject === 'default' && slot.emailAltBytes.length === 0)
    ) {
      for (const em of slot.subjectEmailList) {
        if (matchEmailBytes(target, tAt, Buffer.from(em, 'utf8'))) return email;
      }
    }
    return undefined;
  }

  checkIP(ip: string, options?: unknown): string | undefined {
    const slot = requireX509Slot(this);
    validateString(ip, 'ip');
    parseCheckOptions(options);
    if (ip.includes('\0') || ip.includes('%') || isIP(ip) === 0) throw invalidNameError();
    const target = canonicalizeIP(ip);
    if (target === '') throw invalidNameError();
    for (const cand of slot.ipAltCanonical) {
      if (cand === target) return ip;
    }
    return undefined;
  }

  checkIssued(otherCert: unknown): boolean {
    const slot = requireX509Slot(this);
    const issuerSlot =
      typeof otherCert === 'object' && otherCert !== null ? x509Slots.get(otherCert) : undefined;
    if (!issuerSlot) {
      throw invalidArgType('otherCert', 'an instance of X509Certificate', otherCert);
    }
    if (slot.issuerCanonical !== issuerSlot.subjectCanonical) return false;
    if (slot.akiKeyId !== undefined && issuerSlot.ski !== undefined) {
      if (!bytesEqual(slot.akiKeyId, issuerSlot.ski)) return false;
    }
    if (slot.akiSerial !== undefined && slot.akiSerial !== issuerSlot.serialValue) return false;
    if (slot.akiDirNames !== undefined && slot.akiDirNames.length > 0) {
      if (!slot.akiDirNames.includes(issuerSlot.issuerCanonical)) return false;
    }
    if (issuerSlot.kuPresent && !issuerSlot.kuCertSign) return false;
    return true;
  }

  checkPrivateKey(pkey: unknown): boolean {
    const slot = requireX509Slot(this);
    if (!isKeyObject(pkey)) {
      throw invalidArgType('pkey', 'an instance of KeyObject', pkey);
    }
    const inspected = inspectKeyObjectSlot(pkey);
    if (inspected.kind !== 'private') {
      throw invalidArgValue('pkey', pkey);
    }
    try {
      const derivedPub = createPublicKey(pkey);
      if (!slot.publicKeyCache) {
        slot.publicKeyCache = createPublicKey({ key: slot.spkiDer, format: 'der', type: 'spki' });
      }
      return derivedPub.equals(slot.publicKeyCache);
    } catch {
      return false;
    }
  }

  verify(pkey: unknown): boolean {
    const slot = requireX509Slot(this);
    if (!isKeyObject(pkey)) {
      throw invalidArgType('pkey', 'an instance of KeyObject', pkey);
    }
    const inspected = inspectKeyObjectSlot(pkey);
    if (inspected.kind !== 'public') {
      throw invalidArgValue('pkey', pkey);
    }
    if (!bytesEqual(slot.tbsSigAlgRaw, slot.sigAlgRaw)) return false;
    return verifyAsn1Signature(slot.sigAlgContent, slot.tbsRaw, slot.sigBytes, pkey);
  }

  toLegacyObject(): Record<string, unknown> {
    const slot = requireX509Slot(this);
    const out: Record<string, unknown> = {};
    out.subject = cloneLegacyName(slot.subjectLegacy);
    out.issuer = cloneLegacyName(slot.issuerLegacy);
    out.subjectaltname = slot.subjectAltName;
    if (slot.infoAccessLegacy !== undefined) {
      const iaCopy = Object.create(null) as Record<string, string[]>;
      for (const [k, v] of Object.entries(slot.infoAccessLegacy)) {
        iaCopy[k] = [...v];
      }
      out.infoAccess = iaCopy;
    } else {
      out.infoAccess = undefined;
    }
    out.ca = slot.ca;
    out.modulus = undefined;
    out.exponent = undefined;
    out.pubkey = undefined;
    out.bits = undefined;
    let asn1Curve: string | undefined;
    let nistCurve: string | undefined;
    try {
      const parsedSpki = decodeSpkiDer(slot.spkiDer);
      if (parsedSpki.kind === 'rsa' || parsedSpki.kind === 'rsa-pss') {
        let modHex = parsedSpki.n.toString(16).toUpperCase();
        if ((modHex.length & 1) !== 0) modHex = `0${modHex}`;
        out.modulus = modHex;
        out.bits = bitLengthBigInt(parsedSpki.n);
        out.exponent = `0x${parsedSpki.e.toString(16)}`;
        const outerSpki = readExactTlv(slot.spkiDer, 0x30);
        const kids = readChildren(outerSpki.content);
        out.pubkey = Buffer.from(readBitStringBytes(kids[1]));
      } else if (parsedSpki.kind === 'ec') {
        const outerSpki = readExactTlv(slot.spkiDer, 0x30);
        const kids = readChildren(outerSpki.content);
        out.bits = EC_BITS[parsedSpki.namedCurve];
        out.pubkey = Buffer.from(readBitStringBytes(kids[1]));
        asn1Curve = parsedSpki.namedCurve;
        nistCurve = EC_NIST_NAMES[parsedSpki.namedCurve];
      }
    } catch {
      // Unsupported SPKI algorithms still emit standard envelope metadata.
    }
    out.valid_from = slot.validFrom;
    out.valid_to = slot.validTo;
    out.fingerprint = formatColonFingerprint('sha1', slot.raw);
    out.fingerprint256 = formatColonFingerprint('sha256', slot.raw);
    out.fingerprint512 = formatColonFingerprint('sha512', slot.raw);
    out.ext_key_usage = slot.keyUsage !== undefined ? [...slot.keyUsage] : undefined;
    out.serialNumber = slot.serialNumber;
    out.raw = Buffer.from(slot.raw);
    out.asn1Curve = asn1Curve;
    out.nistCurve = nistCurve;
    return out;
  }
}

Object.defineProperty(X509Certificate, 'name', { value: 'X509Certificate', configurable: true });

// --- Legacy SPKAC Certificate (crypto.Certificate) ---

const spkacAllowedTypes = typeList(['string'], ['ArrayBuffer', 'Buffer', 'TypedArray', 'DataView']);

function getSpkacBytes(spkac: unknown, encoding?: unknown): Uint8Array {
  if (typeof spkac === 'string') {
    if (spkac.length > MAX_SPKAC_BYTES * 4) {
      // Validate encoding first so bad encoding still throws.
      stringBytes('', encoding);
      return new Uint8Array(0);
    }
    return stringBytes(spkac, encoding);
  }
  const view = viewBytes(spkac);
  if (view !== undefined) return view;
  throw invalidArgType('spkac', spkacAllowedTypes, spkac);
}

interface ParsedSpkac {
  pacRaw: Uint8Array;
  spkiRaw: Buffer;
  challenge: Buffer;
  sigAlgContent: Uint8Array;
  sigBytes: Uint8Array;
}

function parseSpkacInput(rawInput: Uint8Array): ParsedSpkac | null {
  if (rawInput.byteLength === 0 || rawInput.byteLength > MAX_SPKAC_BYTES) return null;
  const ascii = decodeLatin1(rawInput).replace(/[\r\n \t]+/g, '');
  if (
    ascii.length === 0 ||
    ascii.length % 4 === 1 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(ascii) ||
    (ascii.includes('=') && ascii.length % 4 !== 0)
  ) {
    return null;
  }
  const der = Buffer.from(ascii, 'base64');
  try {
    const outer = readExactTlv(der, 0x30);
    const outerHdrLen = der.byteLength - outer.content.byteLength;
    const pacNode = readTlv(outer.content, 0);
    if (pacNode.tag !== 0x30) return null;
    const algNode = readTlv(outer.content, pacNode.next);
    if (algNode.tag !== 0x30) return null;
    const sigNode = readTlv(outer.content, algNode.next);
    if (sigNode.next !== outer.content.byteLength) return null;
    const sigBytes = readBitStringBytes(sigNode);

    const pacRaw = der.subarray(outerHdrLen, outerHdrLen + pacNode.next);
    const pacBase = outerHdrLen + pacNode.next - pacNode.content.byteLength;
    const spkiNode = readTlv(pacNode.content, 0);
    if (spkiNode.tag !== 0x30) return null;
    const chalNode = readTlv(pacNode.content, spkiNode.next);
    if (chalNode.tag !== 0x16 || chalNode.next !== pacNode.content.byteLength) return null;

    const spkiRaw = Buffer.from(der.subarray(pacBase, pacBase + spkiNode.next));
    const challenge = Buffer.from(chalNode.content);
    return {
      pacRaw,
      spkiRaw,
      challenge,
      sigAlgContent: algNode.content,
      sigBytes,
    };
  } catch {
    return null;
  }
}

function verifySpkac(spkac: unknown, encoding?: unknown): boolean {
  const bytes = getSpkacBytes(spkac, encoding);
  const parsed = parseSpkacInput(bytes);
  if (!parsed) return false;
  try {
    const pubKey = createPublicKey({ key: parsed.spkiRaw, format: 'der', type: 'spki' });
    return verifyAsn1Signature(parsed.sigAlgContent, parsed.pacRaw, parsed.sigBytes, pubKey);
  } catch {
    return false;
  }
}

function exportPublicKey(spkac: unknown, encoding?: unknown): Buffer {
  const bytes = getSpkacBytes(spkac, encoding);
  const parsed = parseSpkacInput(bytes);
  if (!parsed) return Buffer.alloc(0);
  try {
    const pub = createPublicKey({ key: parsed.spkiRaw, format: 'der', type: 'spki' });
    const pem = pub.export({ format: 'pem', type: 'spki' });
    return Buffer.from(typeof pem === 'string' ? pem : pem.toString('utf8'), 'utf8');
  } catch {
    return Buffer.alloc(0);
  }
}

function exportChallenge(spkac: unknown, encoding?: unknown): Buffer {
  const bytes = getSpkacBytes(spkac, encoding);
  const parsed = parseSpkacInput(bytes);
  if (!parsed) return Buffer.alloc(0);
  return parsed.challenge;
}

export interface CertificateInstance {
  verifySpkac(spkac: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): boolean;
  exportPublicKey(spkac: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): Buffer;
  exportChallenge(spkac: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): Buffer;
}

export interface CertificateConstructor {
  new (): CertificateInstance;
  (): CertificateInstance;
  prototype: CertificateInstance;
  verifySpkac(spkac: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): boolean;
  exportPublicKey(spkac: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): Buffer;
  exportChallenge(spkac: string | ArrayBuffer | ArrayBufferView, encoding?: BufferEncoding): Buffer;
}

const CertificateFn = function Certificate(this: unknown) {
  if (!(this instanceof CertificateFn)) {
    // Certificate supports construction with or without `new`, mirroring Node legacy API.
    return new (CertificateFn as unknown as new () => CertificateInstance)();
  }
};

Object.defineProperties(CertificateFn.prototype, {
  verifySpkac: { writable: true, configurable: true, value: verifySpkac },
  exportPublicKey: { writable: true, configurable: true, value: exportPublicKey },
  exportChallenge: { writable: true, configurable: true, value: exportChallenge },
});

Object.defineProperties(CertificateFn, {
  exportChallenge: { writable: true, configurable: true, enumerable: true, value: exportChallenge },
  exportPublicKey: { writable: true, configurable: true, enumerable: true, value: exportPublicKey },
  verifySpkac: { writable: true, configurable: true, enumerable: true, value: verifySpkac },
});

// Invariant: static and prototype methods defined above match CertificateConstructor.
export const Certificate = CertificateFn as unknown as CertificateConstructor;
