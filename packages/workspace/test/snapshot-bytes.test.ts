import { afterEach, describe, expect, test } from 'bun:test';
import {
  type WorkspaceFileSystem,
  createMemoryFileSystem,
  createOPFSFileSystem,
  createScopedFileSystem,
} from '../src/fs/index.js';
import { createBrowserWorkspace } from '../src/index.js';

const text = new TextEncoder();
const SAMPLES: Record<string, Uint8Array> = {
  'every-byte.bin': Uint8Array.from({ length: 256 }, (_, index) => index),
  'large.bin': Uint8Array.from({ length: 200_000 }, (_, index) => (index * 31) % 256),
  'bom.txt': new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]),
  'cut-short.txt': new Uint8Array([0x68, 0x69, 0xf0, 0x9f]),
  'nul.bin': new Uint8Array([0, 0, 0]),
  'empty.txt': new Uint8Array(),
  'unicode.txt': text.encode('héllo 👋\r\n'),
};

async function writeSamples(fs: WorkspaceFileSystem, dir: string): Promise<void> {
  await fs.promises.mkdir(dir, { recursive: true });
  for (const [name, bytes] of Object.entries(SAMPLES)) {
    await fs.promises.writeFile(`${dir}/${name}`, bytes);
  }
}

async function expectSamples(fs: WorkspaceFileSystem, dir: string): Promise<void> {
  for (const [name, bytes] of Object.entries(SAMPLES)) {
    const actual = await fs.promises.readFile(`${dir}/${name}`);
    expect({ name, same: Buffer.compare(actual, bytes) === 0 }).toEqual({ name, same: true });
  }
}

const realStorage = Object.getOwnPropertyDescriptor(navigator, 'storage');

afterEach(() => {
  if (realStorage) Object.defineProperty(navigator, 'storage', realStorage);
  else Reflect.deleteProperty(navigator, 'storage');
});

const fileSystems: Record<string, () => WorkspaceFileSystem> = {
  memory: () => createMemoryFileSystem({ root: '/work' }),
  opfs: () => {
    const root = new FakeDirectoryHandle('');
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => root },
    });
    return createOPFSFileSystem({ root: '/work' });
  },
  scoped: () =>
    createScopedFileSystem(createMemoryFileSystem({ root: '/' }), {
      virtualRoot: '/work',
      realRoot: '/sessions/a/work',
    }),
};

for (const [kind, create] of Object.entries(fileSystems)) {
  describe(`${kind} file system snapshots`, () => {
    test('restore exact bytes after a JSON round trip', async () => {
      const fs = create();
      await writeSamples(fs, '/work/data');

      const snapshot = JSON.parse(JSON.stringify(await fs.snapshot('/work')));
      await fs.promises.rmdir('/work/data', { recursive: true });
      await fs.restore(snapshot, { clearRoot: true });

      await expectSamples(fs, '/work/data');
    });

    test('keep text readable in the snapshot', async () => {
      const fs = create();
      await fs.promises.mkdir('/work', { recursive: true });
      await fs.promises.writeFile('/work/a.txt', 'héllo');

      const { entries } = await fs.snapshot('/work');

      expect(entries).toEqual([{ path: '/work/a.txt', type: 'file', content: 'héllo' }]);
    });

    test('renaming a directory keeps exact bytes', async () => {
      const fs = create();
      await writeSamples(fs, '/work/before/nested');

      await fs.promises.rename('/work/before', '/work/after');

      await expectSamples(fs, '/work/after/nested');
      await expect(fs.promises.stat('/work/before')).rejects.toThrow();
    });
  });
}

test('saved workspace snapshots restore exact bytes', async () => {
  const workspace = await createBrowserWorkspace({ id: 'bytes', root: '/work', storage: 'memory' });
  await writeSamples(workspace.fs, '/work/data');

  const saved = await workspace.snapshots.create();
  await workspace.fs.promises.rmdir('/work/data', { recursive: true });
  await workspace.snapshots.restore(saved.id);

  await expectSamples(workspace.fs, '/work/data');
});

/** The part of the OPFS handle API that `createOPFSFileSystem` uses. */
class FakeFileHandle {
  readonly kind = 'file';
  data = new Uint8Array();
  constructor(readonly name: string) {}
  async getFile() {
    return new File([this.data], this.name);
  }
  async createWritable() {
    const parts: Uint8Array[] = [];
    return {
      write: async (chunk: string | ArrayBuffer) => {
        parts.push(typeof chunk === 'string' ? text.encode(chunk) : new Uint8Array(chunk));
      },
      close: async () => {
        this.data = new Uint8Array(Buffer.concat(parts));
      },
    };
  }
}

class FakeDirectoryHandle {
  readonly kind = 'directory';
  readonly children = new Map<string, FakeFileHandle | FakeDirectoryHandle>();
  constructor(readonly name: string) {}
  async *values() {
    yield* this.children.values();
  }
  async getFileHandle(name: string, options?: { create?: boolean }) {
    return this.child(name, 'file', options, () => new FakeFileHandle(name));
  }
  async getDirectoryHandle(name: string, options?: { create?: boolean }) {
    return this.child(name, 'directory', options, () => new FakeDirectoryHandle(name));
  }
  async removeEntry(name: string) {
    if (!this.children.delete(name)) throw new DOMException(name, 'NotFoundError');
  }
  private child(
    name: string,
    kind: 'file' | 'directory',
    options: { create?: boolean } | undefined,
    make: () => FakeFileHandle | FakeDirectoryHandle,
  ) {
    const existing = this.children.get(name);
    if (existing && existing.kind !== kind) throw new DOMException(name, 'TypeMismatchError');
    if (existing) return existing;
    if (!options?.create) throw new DOMException(name, 'NotFoundError');
    const created = make();
    this.children.set(name, created);
    return created;
  }
}
