import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAppleContainerProvider } from '../src/remote/apple-container/index.js';
import type { HostCommandRunner } from '../src/remote/host/types.js';
import { createNodeCommandRunner } from '../src/remote/node/command.js';

/** Linux rejects any single command argument longer than this. */
const LINUX_MAX_ARG_BYTES = 128 * 1024;

const EVERY_BYTE = Uint8Array.from({ length: 256 }, (_, index) => index);
/** Its base64 is longer than the 1 MiB default output limit. */
const LARGE = Uint8Array.from({ length: 1_200_000 }, (_, index) => (index * 31) % 256);

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function temporaryRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'inbrowser-bytes-'));
  directories.push(dir);
  return dir;
}

/** Runs the provider's real shell commands on this machine instead of in a container. */
function createLocalShellRunner(): HostCommandRunner {
  const local = createNodeCommandRunner();
  return {
    async run(args, options) {
      if (args[1] !== 'exec') {
        return { stdout: '', stderr: '', exitCode: 0 };
      }
      const command = String(args.at(-1));
      if (command.length >= LINUX_MAX_ARG_BYTES) throw new Error('Argument list too long');
      return local.run(['sh', '-c', command], options);
    },
  };
}

async function createSession(root: string) {
  const provider = createAppleContainerProvider({
    image: 'unused',
    commandRunner: createLocalShellRunner(),
  });
  return provider.createSession({ id: 'bytes', root });
}

describe('apple container provider file contents', () => {
  test('reads and writes files past the output and argument limits', async () => {
    const root = await temporaryRoot();
    const session = await createSession(root);

    for (const [name, bytes] of Object.entries({ EVERY_BYTE, LARGE, empty: new Uint8Array() })) {
      await session.writeFile(`${root}/${name}`, bytes);
      expect(Buffer.compare(await readFile(`${root}/${name}`), bytes)).toBe(0);
      expect(Buffer.compare(await session.readFile(`${root}/${name}`), bytes)).toBe(0);
    }
  });

  test('replaces a longer file instead of appending to it', async () => {
    const root = await temporaryRoot();
    const session = await createSession(root);
    await session.writeFile(`${root}/file`, LARGE);
    await session.writeFile(`${root}/file`, EVERY_BYTE);
    expect(Buffer.compare(await readFile(`${root}/file`), EVERY_BYTE)).toBe(0);
  });

  test('snapshot and restore keep exact bytes after a JSON round trip', async () => {
    const source = await temporaryRoot();
    const session = await createSession(source);
    await writeFile(`${source}/every-byte.bin`, EVERY_BYTE);
    await writeFile(`${source}/large.bin`, LARGE);
    await writeFile(`${source}/text.txt`, '\ufeffhéllo\n');

    const snapshot = JSON.parse(JSON.stringify(await session.snapshot()));
    await Promise.all((await readdir(source)).map((name) => rm(`${source}/${name}`)));
    await session.restore(snapshot, { clearRoot: true });

    expect(Buffer.compare(await readFile(`${source}/every-byte.bin`), EVERY_BYTE)).toBe(0);
    expect(Buffer.compare(await readFile(`${source}/large.bin`), LARGE)).toBe(0);
    expect(await readFile(`${source}/text.txt`, 'utf8')).toBe('\ufeffhéllo\n');
  });
});
