// Streaming insertion of preview scripts into an HTML response.
//
// Holds only leading bytes that may still be prelude (whitespace, doctype,
// comments, html start tag) and decides as soon as either a head start tag is
// found anchored after that prelude or other content rules one out. Unanchored
// searching or late <head> would corrupt `<script>t="<head>"</script>` or
// inject into `<!-- <head> -->`. The held prefix is bounded; at the bound, at
// EOF, or when an implicit-head element appears, injection falls back to after
// the doctype (or html tag), else the start of content after any UTF-8 BOM.
// Scanning is incremental on bytes so chunked trickles are linear and
// non-ASCII content is never decoded or re-encoded.

/** Leading bytes held while the insertion point is undecided. */
export const HEAD_HOLD_BYTES = 65536;

type TagMode = {
  k: 'tag';
  kind: 'doctype' | 'html' | 'head';
  quote: number;
  afterEq: boolean;
  afterWs: boolean;
};

type Mode =
  | { k: 'outside'; pending: string }
  | { k: 'comment'; len: number; dashes: number; bang: boolean }
  | TagMode;

function concat(parts: Uint8Array[], size: number): Uint8Array {
  if (parts.length === 1 && parts[0].length === size) return parts[0];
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
  #bomDone = false;
  #mark = 0;
  #passthrough = false;
  #bodyPos = 0;
  #fallback = 0;
  #sawDoctype = false;
  #sawHtml = false;
  #mode: Mode = { k: 'outside', pending: '' };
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
  #byteAt(index: number): number {
    let off = index;
    for (const part of this.#parts) {
      if (off < part.length) return part[off];
      off -= part.length;
    }
    return 0;
  }
  /** Returns the bytes that may be delivered now, possibly none. */
  write(bytes: Uint8Array): Uint8Array[] {
    if (this.#decided) return [bytes];
    if (bytes.length === 0) return [];
    const startHeld = this.#held;
    this.#parts.push(bytes);
    this.#held += bytes.length;
    if (!this.#bomDone) {
      // Hold 1-2 bytes of a potential UTF-8/UTF-16 BOM until disambiguated.
      const b0 = this.#byteAt(0);
      if (b0 === 0xff || b0 === 0xfe) {
        if (this.#held < 2 && this.#held < this.holdBytes) return [];
        if (this.#held >= 2) {
          const b1 = this.#byteAt(1);
          if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) {
            // Uncharsetted text/html with a UTF-16 BOM: prepending ASCII UTF-8
            // would corrupt decoding, so pass through unmodified.
            this.#bomDone = true;
            this.#passthrough = true;
            return this.#emit();
          }
        }
      } else if (b0 === 0xef) {
        if (this.#held === 1 && this.#held < this.holdBytes) return [];
        if (this.#held >= 2 && this.#byteAt(1) === 0xbb) {
          if (this.#held === 2 && this.#held < this.holdBytes) return [];
          // A UTF-8 byte order mark stays in front of everything, as bytes.
          if (this.#held >= 3 && this.#byteAt(2) === 0xbf) this.#mark = 3;
        }
      }
      this.#bomDone = true;
      for (let i = this.#mark; i < startHeld; i++) {
        const res = this.#feed(this.#byteAt(i));
        this.#bodyPos++;
        if (res !== 'none') return this.#emit();
      }
    }
    const skip = startHeld < this.#mark ? this.#mark - startHeld : 0;
    for (let i = skip; i < bytes.length; i++) {
      const res = this.#feed(bytes[i]);
      this.#bodyPos++;
      if (res !== 'none') return this.#emit();
    }
    if (this.#held >= this.holdBytes) return this.#emit();
    return [];
  }
  /** Returns whatever is still held, with the script at the fallback position. */
  end(): Uint8Array[] {
    return this.#decided ? [] : this.#emit();
  }
  #feed(b: number): 'head' | 'fallback' | 'none' {
    const m = this.#mode;
    if (m.k === 'comment') {
      // Abrupt `<!-->` / `<!--->` and bogus `--!>` close per WHATWG tokenization.
      m.len++;
      if ((m.len === 5 && b === 62) || (m.len === 6 && b === 62 && m.dashes === 1 && !m.bang)) {
        this.#mode = { k: 'outside', pending: '' };
        return 'none';
      }
      if (m.bang) {
        if (b === 62) {
          this.#mode = { k: 'outside', pending: '' };
          return 'none';
        }
        m.bang = false;
        m.dashes = b === 45 ? 1 : 0;
        return 'none';
      }
      if (b === 45) m.dashes++;
      else if (b === 62 && m.dashes >= 2) this.#mode = { k: 'outside', pending: '' };
      else if (b === 33 && m.dashes >= 2) {
        m.bang = true;
        m.dashes = 0;
      } else m.dashes = 0;
      return 'none';
    }
    if (m.k === 'tag') return this.#feedTag(m, b);
    const ws = b === 32 || b === 9 || b === 10 || b === 12 || b === 13;
    if (m.pending === '') {
      if (ws) return 'none';
      if (b !== 60) return 'fallback';
      m.pending = '<';
      return 'none';
    }
    const term = b === 62 || b === 47 || ws;
    if (m.pending === '<!doctype' && !this.#sawDoctype && !this.#sawHtml) {
      if (!term) return 'fallback';
      this.#mode = { k: 'tag', kind: 'doctype', quote: 0, afterEq: false, afterWs: true };
      return this.#feedTag(this.#mode, b);
    }
    if (m.pending === '<html' && !this.#sawHtml) {
      if (!term) return 'fallback';
      this.#mode = { k: 'tag', kind: 'html', quote: 0, afterEq: false, afterWs: true };
      return this.#feedTag(this.#mode, b);
    }
    if (m.pending === '<head') {
      if (!term) return 'fallback';
      this.#mode = { k: 'tag', kind: 'head', quote: 0, afterEq: false, afterWs: true };
      return this.#feedTag(this.#mode, b);
    }
    const lc = b >= 65 && b <= 90 ? b + 32 : b;
    const np = m.pending + String.fromCharCode(lc);
    if (np === '<!--') {
      this.#mode = { k: 'comment', len: 4, dashes: 0, bang: false };
      return 'none';
    }
    const possible =
      '<!--'.startsWith(np) ||
      (!this.#sawDoctype && !this.#sawHtml && '<!doctype'.startsWith(np)) ||
      (!this.#sawHtml && '<html'.startsWith(np)) ||
      '<head'.startsWith(np);
    if (!possible) return 'fallback';
    m.pending = np;
    return 'none';
  }
  /** Skips `>` inside quoted attribute values so `<html data-x=">">` is intact. */
  #feedTag(m: TagMode, ch: number): 'head' | 'fallback' | 'none' {
    if (m.quote) {
      if (ch === m.quote) m.quote = 0;
      return 'none';
    }
    const ws = ch === 32 || ch === 9 || ch === 10 || ch === 12 || ch === 13;
    if ((ch === 34 || ch === 39) && (m.afterEq || (m.kind === 'doctype' && m.afterWs))) {
      m.quote = ch;
      m.afterEq = false;
      m.afterWs = false;
      return 'none';
    }
    if (ch === 62) {
      const end = this.#bodyPos + 1;
      this.#fallback = end;
      this.#mode = { k: 'outside', pending: '' };
      if (m.kind === 'head') return 'head';
      if (m.kind === 'doctype') this.#sawDoctype = true;
      else this.#sawHtml = true;
      return 'none';
    }
    if (ch === 61) m.afterEq = true;
    else if (!ws) m.afterEq = false;
    m.afterWs = ws;
    return 'none';
  }
  #emit(): Uint8Array[] {
    const prefix = concat(this.#parts, this.#held);
    this.#decided = true;
    this.#bomDone = true;
    this.#parts = [];
    this.#held = 0;
    if (this.#passthrough) return prefix.length ? [prefix] : [];
    const at = this.#mark + this.#fallback;
    const output = new Uint8Array(prefix.length + this.#script.length);
    output.set(prefix.subarray(0, at), 0);
    output.set(this.#script, at);
    output.set(prefix.subarray(at), at + this.#script.length);
    return [output];
  }
}
