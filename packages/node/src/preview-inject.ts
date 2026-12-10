// Streaming insertion of preview scripts into an HTML response.
//
// Holds only leading bytes that may still be prelude (whitespace, doctype,
// comments, html start tag) and decides as soon as either a head start tag is
// found anchored after that prelude or other content rules one out. Unanchored
// searching or late <head> would corrupt `<script>t="<head>"</script>` or
// inject into `<!-- <head> -->`. The held prefix is bounded; at the bound, at
// EOF, or when an implicit-head element appears, injection falls back to after
// the doctype (or html tag), else the start of content after any BOM.
//
// Matching is done on a one-byte-per-character view, so positions are byte
// offsets and non-ASCII content is never decoded or re-encoded.

/** Leading bytes held while the insertion point is undecided. */
export const HEAD_HOLD_BYTES = 65536;

type Scan =
  | { kind: 'head'; at: number }
  | { kind: 'fallback'; at: number }
  | { kind: 'undecided'; at: number };

const WS = /[\t\n\f\r ]/;

/**
 * Scans `>` of a tag, skipping `>` inside single- or double-quoted attribute
 * values so `<html data-x=">">` or a complex doctype is not truncated.
 */
function tagEnd(source: string, from: number, doctype: boolean): number {
  let quote = 0;
  let afterEq = false;
  let afterWs = true;
  for (let i = from; i < source.length; i++) {
    const ch = source.charCodeAt(i);
    if (quote) {
      if (ch === quote) quote = 0;
      continue;
    }
    const ws = ch === 32 || ch === 9 || ch === 10 || ch === 12 || ch === 13;
    if ((ch === 34 || ch === 39) && (afterEq || (doctype && afterWs))) {
      quote = ch;
      afterEq = false;
      afterWs = false;
      continue;
    }
    if (ch === 62) return i + 1;
    if (ch === 61) afterEq = true;
    else if (!ws) afterEq = false;
    afterWs = ws;
  }
  return -1;
}

/** Abrupt `<!-->` / `<!--->` and bogus `--!>` close per WHATWG tokenization. */
function commentEnd(source: string, from: number): number {
  if (source.startsWith('<!-->', from)) return from + 5;
  if (source.startsWith('<!--->', from)) return from + 6;
  const a = source.indexOf('-->', from + 4);
  const b = source.indexOf('--!>', from + 4);
  if (a < 0) return b < 0 ? -1 : b + 4;
  return b >= 0 && b < a ? b + 4 : a + 3;
}

function startsTag(lower: string, pos: number, tag: string): boolean {
  if (!lower.startsWith(tag, pos)) return false;
  const next = pos + tag.length;
  if (next >= lower.length) return true;
  const ch = lower[next];
  return ch === '>' || ch === '/' || WS.test(ch);
}

function scan(source: string): Scan {
  const lower = source.toLowerCase();
  let pos = 0;
  let fallback = 0;
  let sawDoctype = false;
  let sawHtml = false;
  while (pos < lower.length) {
    if (WS.test(lower[pos])) {
      pos++;
      continue;
    }
    if (lower[pos] !== '<') return { kind: 'fallback', at: fallback };
    const rem = lower.length - pos;
    if (lower.startsWith('<!--', pos)) {
      // Avoid `<!---` or `<!--` at end being treated as fully parsed.
      if (rem < 5 || (rem === 5 && lower[pos + 4] === '-'))
        return { kind: 'undecided', at: fallback };
      const end = commentEnd(source, pos);
      if (end < 0) return { kind: 'undecided', at: fallback };
      pos = end;
      continue;
    }
    const remStr = rem < 10 ? lower.slice(pos) : '';
    const possible =
      rem < 10 &&
      ('<!--'.startsWith(remStr) ||
        (!sawDoctype && !sawHtml && '<!doctype'.startsWith(remStr)) ||
        (!sawHtml && '<html'.startsWith(remStr)) ||
        '<head'.startsWith(remStr));
    if (!sawDoctype && !sawHtml && startsTag(lower, pos, '<!doctype')) {
      if (pos + 9 >= lower.length) return { kind: 'undecided', at: fallback };
      const end = tagEnd(source, pos + 9, true);
      if (end < 0) return { kind: 'undecided', at: fallback };
      pos = end;
      fallback = end;
      sawDoctype = true;
      continue;
    }
    if (!sawHtml && startsTag(lower, pos, '<html')) {
      if (pos + 5 >= lower.length) return { kind: 'undecided', at: fallback };
      const end = tagEnd(source, pos + 5, false);
      if (end < 0) return { kind: 'undecided', at: fallback };
      pos = end;
      fallback = end;
      sawHtml = true;
      continue;
    }
    if (startsTag(lower, pos, '<head')) {
      if (pos + 5 >= lower.length) return { kind: 'undecided', at: fallback };
      const end = tagEnd(source, pos + 5, false);
      if (end < 0) return { kind: 'undecided', at: fallback };
      return { kind: 'head', at: end };
    }
    if (possible) return { kind: 'undecided', at: fallback };
    return { kind: 'fallback', at: fallback };
  }
  return { kind: 'undecided', at: fallback };
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export class HeadInjector {
  #parts: Uint8Array[] = [];
  #held = 0;
  #decided = false;
  readonly #script: Uint8Array;
  constructor(
    script: string,
    private readonly holdBytes = HEAD_HOLD_BYTES,
  ) {
    this.#script = new TextEncoder().encode(script);
  }
  /** Bytes currently held back from the consumer. */
  get held(): number {
    return this.#held;
  }
  /** Returns the bytes that may be delivered now, possibly none. */
  write(bytes: Uint8Array): Uint8Array[] {
    if (this.#decided) return [bytes];
    if (bytes.length === 0) return [];
    this.#parts.push(bytes);
    this.#held += bytes.length;
    return this.#decide(this.#held >= this.holdBytes);
  }
  /** Returns whatever is still held, with the script at the fallback position. */
  end(): Uint8Array[] {
    return this.#decided ? [] : this.#decide(true);
  }
  #decide(final: boolean): Uint8Array[] {
    const prefix = concat(this.#parts, this.#held);
    this.#parts = [prefix];
    // Hold 1-2 bytes of a potential UTF-8 BOM until disambiguated; otherwise a
    // split BOM would look like non-whitespace content and inject before it.
    if (
      !final &&
      ((prefix.length === 1 && prefix[0] === 0xef) ||
        (prefix.length === 2 && prefix[0] === 0xef && prefix[1] === 0xbb))
    )
      return [];
    // A UTF-8 byte order mark stays in front of everything, as bytes.
    const mark = prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ? 3 : 0;
    const source = new TextDecoder('latin1').decode(prefix.subarray(mark));
    const result = scan(source);
    if (!final && result.kind === 'undecided') return [];
    const at = mark + result.at;
    this.#decided = true;
    this.#parts = [];
    this.#held = 0;
    const output = new Uint8Array(prefix.length + this.#script.length);
    output.set(prefix.subarray(0, at), 0);
    output.set(this.#script, at);
    output.set(prefix.subarray(at), at + this.#script.length);
    return [output];
  }
}
