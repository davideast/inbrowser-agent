import { record } from './protocol';
import { styleCodes } from './style-codes';

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const HEX_CLOSE_SEQ = '\u001b[39m';
const BOLD_CODE = 1;
const DIM_CODE = 2;

function invalid(name: string) {
  return Object.assign(new TypeError(`Invalid ${name}`), { code: 'ERR_INVALID_ARG_TYPE' });
}

function invalidFormat(message = 'Invalid format') {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_VALUE' });
}

function replaceCloseCode(
  str: string,
  closeSeq: string,
  openSeq: string,
  keepClose: boolean,
): string {
  const closeLen = closeSeq.length;
  let index = str.indexOf(closeSeq);
  if (index === -1) return str;

  let result = '';
  let lastIndex = 0;
  const replacement = keepClose ? closeSeq + openSeq : openSeq;

  do {
    const afterClose = index + closeLen;
    if (afterClose < str.length) {
      result += str.slice(lastIndex, index) + replacement;
      lastIndex = afterClose;
    } else {
      break;
    }
    index = str.indexOf(closeSeq, lastIndex);
  } while (index !== -1);

  return result + str.slice(lastIndex);
}

function hexOpenSeq(hex: string): string {
  const normalized =
    hex.length === 4 ? hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3] : hex.slice(1);
  const r = Number.parseInt(normalized.slice(0, 2), 16);
  const g = Number.parseInt(normalized.slice(2, 4), 16);
  const b = Number.parseInt(normalized.slice(4, 6), 16);
  return `\u001b[38;2;${r};${g};${b}m`;
}

export function createStyleText(
  defaultStream: () => unknown,
  environment: () => Record<string, unknown>,
) {
  return function styleText(
    format: unknown,
    text: unknown,
    options: { validateStream?: unknown; stream?: unknown } = {},
  ) {
    if (typeof text !== 'string') throw invalid('text');
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw invalid('options');
    }
    const { validateStream = true, stream = defaultStream() } = options;
    if (typeof validateStream !== 'boolean') throw invalid('options.validateStream');
    let colorize = true;
    if (validateStream) {
      if (
        !record(stream) ||
        !(
          (typeof stream.pipeThrough === 'function' &&
            typeof stream.getReader === 'function' &&
            typeof stream.cancel === 'function') ||
          (typeof stream.getWriter === 'function' && typeof stream.abort === 'function') ||
          stream._readableState ||
          stream._writableState ||
          (typeof stream.on === 'function' &&
            (typeof stream.write === 'function' || typeof stream.pipe === 'function'))
        )
      )
        throw invalid('stream');
      const force = environment().FORCE_COLOR;
      colorize =
        force !== undefined
          ? ['', '1', 'true', '2', '3'].includes(String(force))
          : !!stream.isTTY &&
            (typeof stream.getColorDepth !== 'function' || stream.getColorDepth() > 2);
    }
    let before = '';
    let after = '';
    let processedText = text;
    for (const key of Array.isArray(format) ? format : [format]) {
      if (key === 'none') continue;
      if (typeof key === 'string' && key[0] === '#') {
        if (!HEX_COLOR_RE.test(key)) {
          throw invalidFormat('format must be a valid hex color (#RGB or #RRGGBB)');
        }
        if (colorize) {
          const openSeq = hexOpenSeq(key);
          before += openSeq;
          after = HEX_CLOSE_SEQ + after;
          processedText = replaceCloseCode(processedText, HEX_CLOSE_SEQ, openSeq, false);
        }
        continue;
      }
      if (typeof key !== 'string' || !Object.hasOwn(styleCodes, key)) throw invalidFormat();
      const codes = styleCodes[key]!;
      if (colorize) {
        const openSeq = `\u001b[${codes[0]}m`;
        const closeSeq = `\u001b[${codes[1]}m`;
        const keepClose = codes[0] === BOLD_CODE || codes[0] === DIM_CODE;
        before += openSeq;
        after = closeSeq + after;
        processedText = replaceCloseCode(processedText, closeSeq, openSeq, keepClose);
      }
    }
    return colorize ? before + processedText + after : text;
  };
}
