import { createPunycodeBuiltin } from '../punycode';

const punycode = createPunycodeBuiltin();

export const { version, ucs2, decode, encode, toASCII, toUnicode } = punycode;
export default punycode;
