import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = process.env.CONFORMANCE_ROOT || '/work';
const dir = path.join(root, 'env-probe');
fs.mkdirSync(dir, { recursive: true });
const prevCwd = process.cwd();
process.chdir(dir);

function catchErr(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    return { code: err?.code ?? null, path: err?.path ?? null, name: err?.name ?? null };
  }
}

const missingDefault = catchErr(() => process.loadEnvFile());

process.env.KEEP_EXISTING = 'original';
fs.writeFileSync(
  path.join(dir, '.env'),
  [
    '# comment line',
    'KEEP_EXISTING=overwritten',
    'BASIC_KEY=hello',
    'QUOTED_DOUBLE="line1\\nline2"',
    "QUOTED_SINGLE='raw\\nvalue'",
    'export EXPORTED_KEY=yes',
    'EMPTY_KEY=',
  ].join('\n'),
  'utf8',
);
process.loadEnvFile();

const customFile = path.join(dir, 'custom.env');
fs.writeFileSync(customFile, 'FROM_STR=1\n', 'utf8');
process.loadEnvFile(customFile);

const urlFile = path.join(dir, 'url.env');
fs.writeFileSync(urlFile, 'FROM_URL=2\n', 'utf8');
process.loadEnvFile(pathToFileURL(urlFile));

const bufFile = path.join(dir, 'buf.env');
fs.writeFileSync(bufFile, 'FROM_BUF=3\n', 'utf8');
process.loadEnvFile(Buffer.from(bufFile, 'utf8'));

const u8File = path.join(dir, 'u8.env');
fs.writeFileSync(u8File, 'FROM_U8=4\n', 'utf8');
process.loadEnvFile(new TextEncoder().encode(u8File));

const badNull = catchErr(() => process.loadEnvFile('bad\0.env'));
const badType = catchErr(() => process.loadEnvFile(123));

process.chdir(prevCwd);

console.log(
  JSON.stringify({
    missingDefault,
    keepExisting: process.env.KEEP_EXISTING,
    basic: process.env.BASIC_KEY,
    quotedDouble: process.env.QUOTED_DOUBLE,
    quotedSingle: process.env.QUOTED_SINGLE,
    exported: process.env.EXPORTED_KEY,
    empty: process.env.EMPTY_KEY,
    fromStr: process.env.FROM_STR,
    fromUrl: process.env.FROM_URL,
    fromBuf: process.env.FROM_BUF,
    fromU8: process.env.FROM_U8,
    badNullCode: badNull?.code ?? null,
    badTypeCode: badType?.code ?? null,
  }),
);
