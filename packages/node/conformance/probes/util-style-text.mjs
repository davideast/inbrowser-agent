import { PassThrough } from 'node:stream';
import { styleText } from 'node:util';

function catchCode(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return err?.code ?? err?.name ?? String(err);
  }
}

const nonTty = new PassThrough();
const tty8 = Object.assign(new PassThrough(), { isTTY: true, getColorDepth: () => 8 });

console.log(
  JSON.stringify({
    red: styleText('red', 'hi', { validateStream: false }),
    multi: styleText(['bold', 'underline', 'cyan'], 'msg', { validateStream: false }),
    nested: styleText('blue', `a ${styleText('red', 'b', { validateStream: false })} c`, {
      validateStream: false,
    }),
    nestedEnd: styleText('blue', `a ${styleText('red', 'b', { validateStream: false })}`, {
      validateStream: false,
    }),
    nestedBoldDim: styleText('bold', `a ${styleText('dim', 'b', { validateStream: false })} c`, {
      validateStream: false,
    }),
    hex3: styleText('#0f8', 'rgb', { validateStream: false }),
    hex6: styleText('#123456', 'hex', { validateStream: false }),
    hexNested: styleText('#123456', `x ${styleText('red', 'y', { validateStream: false })} z`, {
      validateStream: false,
    }),
    bgBright: styleText(['bgGreen', 'redBright', 'italic'], 'x', { validateStream: false }),
    emptyFmt: styleText([], 'plain', { validateStream: false }),
    noneFmt: styleText('none', 'plain', { validateStream: false }),
    emptyText: styleText('green', '', { validateStream: false }),
    nonTty: styleText('red', 'hi', { stream: nonTty }),
    tty8: styleText('red', 'hi', { stream: tty8 }),
    errBadStream: catchCode(() => styleText('red', 'hi', { stream: {} })),
    errBadText: catchCode(() => styleText('red', 123, { validateStream: false })),
    errNullOptions: catchCode(() => styleText('red', 'hi', null)),
    errNumOptions: catchCode(() => styleText('red', 'hi', 42)),
    errArrOptions: catchCode(() => styleText('red', 'hi', [])),
    errFnOptions: catchCode(() => styleText('red', 'hi', () => {})),
    errBadFmt: catchCode(() => styleText('not-a-color', 'hi', { validateStream: false })),
    errBadHex: catchCode(() => styleText('#12', 'hi', { validateStream: false })),
  }),
);
