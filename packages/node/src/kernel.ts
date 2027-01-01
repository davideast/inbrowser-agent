import './dispose-symbols';
import { Buffer } from 'buffer';
import { Volume } from 'memfs';
import { copyFileMode } from './copy-file-mode';
import { errorTaxonomy } from './errors';
import { parseMountEntries } from './mount-entries';
import { isFlowBuffer, notifyStdinFlow } from './output-pipe';
import {
  CAPACITY,
  HEADER_BYTES,
  SEEK_CUR,
  SEEK_END,
  SEEK_SET,
  SYSCALL_FRAMING_SLACK,
  type StdioBindings,
  VERSION,
  createSyscallResponder,
  errorRecord,
  fault,
  isStdioBindings,
  record,
} from './protocol';
import { installResourcePolicy, requireResourcePolicy, resourceLimits } from './resource-policy';
import { type FilesystemSnapshot, type SnapshotEntry, parseSnapshot } from './snapshot';
import { TerminalInput } from './terminal-input';

const S_IFMT = 0o170000;
const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

const O_RDONLY = 0;
const O_WRONLY = 1;
const O_RDWR = 2;
const O_CREAT = 64;
const O_EXCL = 128;
const O_NOCTTY = 256;
const O_TRUNC = 512;
const O_APPEND = 1024;
const O_NONBLOCK = 2048;
const O_DSYNC = 4096;
const O_DIRECT = 16384;
const O_DIRECTORY = 65536;
const O_NOFOLLOW = 131072;
const O_NOATIME = 262144;
const O_SYNC = 1052672;
// Linux fs.constants surface: O_SYMLINK is macOS-only and intentionally omitted.
const KNOWN_OPEN_FLAGS =
  O_WRONLY |
  O_RDWR |
  O_CREAT |
  O_EXCL |
  O_NOCTTY |
  O_TRUNC |
  O_APPEND |
  O_NONBLOCK |
  O_DSYNC |
  O_DIRECT |
  O_DIRECTORY |
  O_NOFOLLOW |
  O_NOATIME |
  O_SYNC;

const COPYFILE_EXCL = 1;
const COPYFILE_FICLONE_FORCE = 4;

const FS_CONSTANTS: Record<string, number> = {
  O_RDONLY,
  O_WRONLY,
  O_RDWR,
  S_IFMT,
  S_IFREG,
  S_IFDIR,
  S_IFCHR: 0o020000,
  S_IFBLK: 0o060000,
  S_IFIFO: 0o010000,
  S_IFLNK,
  S_IFSOCK: 0o140000,
  O_CREAT,
  O_EXCL,
  O_NOCTTY,
  O_TRUNC,
  O_APPEND,
  O_DIRECTORY,
  O_NOATIME,
  O_NOFOLLOW,
  O_SYNC,
  O_DSYNC,
  O_DIRECT,
  O_NONBLOCK,
  S_IRWXU: 0o700,
  S_IRUSR: 0o400,
  S_IWUSR: 0o200,
  S_IXUSR: 0o100,
  S_IRWXG: 0o070,
  S_IRGRP: 0o040,
  S_IWGRP: 0o020,
  S_IXGRP: 0o010,
  S_IRWXO: 0o007,
  S_IROTH: 0o004,
  S_IWOTH: 0o002,
  S_IXOTH: 0o001,
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  UV_FS_SYMLINK_DIR: 1,
  UV_FS_SYMLINK_JUNCTION: 2,
  UV_FS_COPYFILE_EXCL: 1,
  UV_FS_COPYFILE_FICLONE: 2,
  UV_FS_COPYFILE_FICLONE_FORCE: 4,
  COPYFILE_EXCL: 1,
  COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE_FORCE: 4,
  UV_FS_O_FILEMAP: 0,
  UV_FS_O_TEMPORARY: 0,
  UV_FS_O_SHORT_LIVED: 0,
  UV_FS_O_SEQUENTIAL: 0,
  UV_FS_O_RANDOM: 0,
};

const MAX_PATH_BYTES = 4096;
const MAX_SYMLINK_BYTES = 8192;
const MAX_PATH_DEPTH = 256;
const MAX_SYMLINK_HOPS = 40;
const MAX_HARD_LINKS = 65000;
const MAX_FILE_BYTES = 0x7fffffff;
const ALIAS_BASE = 0x80000000;
const EMPTY_BYTES = new Uint8Array(0);
const utf8Encoder = new TextEncoder();

interface VolumeUsage {
  inodes: number;
  links: number;
  bytes: number;
  nextIno: number;
}
interface KNode {
  ino: number;
  mode: number;
  nlink: number;
  _nlink: number;
  _atime: Date;
  _mtime: Date;
  _ctime: Date;
  _birthtime?: Date;
  buf?: Uint8Array;
  symlink?: string;
  canRead(): boolean;
  canWrite(): boolean;
  canExecute(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymlink(): boolean;
  getSize(): number;
}
interface KLink {
  vol: object;
  parent: KLink | null;
  name: string;
  length: number;
  _steps: string[];
  children: Map<string, KLink | undefined>;
  getNode(): KNode;
  createChild(name: string, node?: KNode): KLink;
  setChild(name: string, link?: KLink): KLink;
  deleteChild(link: KLink): void;
  getChild(name: string): KLink | undefined;
}
interface KFile {
  fd: number;
  flags: number;
  position: number;
  link: KLink;
  node: KNode;
}
interface KVol {
  root: KLink;
  openFiles: number;
  maxFiles: number;
  inodes: Record<number, KNode | undefined>;
  fds: Record<number, KFile | undefined>;
  createNode(mode?: number): KNode;
  deleteNode(node: KNode): void;
}
interface NodeAccounting {
  vol: KVol;
  node: KNode;
  usage: VolumeUsage;
  links: number;
  fds: number;
  // Logical payload: regular-file size (leading bytes of buf, which may have
  // bounded backing slack for amortized appends) or symlink target utf8 bytes.
  bytes: number;
  buf: Uint8Array;
  counted: boolean;
  attachedLinks: Set<KLink>;
}

const ERRNO_TABLE: Record<string, [number, string]> = {
  EPERM: [-1, 'operation not permitted'],
  ENOENT: [-2, 'no such file or directory'],
  EIO: [-5, 'i/o error'],
  EBADF: [-9, 'bad file descriptor'],
  EAGAIN: [-11, 'resource temporarily unavailable'],
  EACCES: [-13, 'permission denied'],
  EBUSY: [-16, 'resource busy or locked'],
  EEXIST: [-17, 'file already exists'],
  ENOTDIR: [-20, 'not a directory'],
  EISDIR: [-21, 'illegal operation on a directory'],
  EINVAL: [-22, 'invalid argument'],
  EMFILE: [-24, 'too many open files'],
  ENOSPC: [-28, 'no space left on device'],
  ESPIPE: [-29, 'invalid seek'],
  EMLINK: [-31, 'too many links'],
  ENAMETOOLONG: [-36, 'name too long'],
  ENOTEMPTY: [-39, 'directory not empty'],
  ELOOP: [-40, 'too many symbolic links encountered'],
};

function makeFsError(code: string, syscall: string, target?: string, dest?: string): Error {
  const entry = Object.prototype.hasOwnProperty.call(ERRNO_TABLE, code)
    ? ERRNO_TABLE[code]
    : undefined;
  const [errno, text] = entry ?? [-5, 'i/o error'];
  const message =
    `${code}: ${text}, ${syscall}` +
    (target === undefined ? '' : ` '${target}'`) +
    (dest === undefined ? '' : ` -> '${dest}'`);
  const err = fault(code, message);
  Object.assign(err, { errno, syscall });
  if (target !== undefined) Object.assign(err, { path: target });
  if (dest !== undefined) Object.assign(err, { dest });
  return err;
}

function invalidArgType(message: string): Error {
  return Object.assign(new TypeError(message), { code: 'ERR_INVALID_ARG_TYPE' });
}

const volumeUsages = new WeakMap<object, VolumeUsage>();
const nodeAccountings = new WeakMap<object, NodeAccounting>();
const reachableLinks = new WeakSet<object>();
let movingLink: KLink | undefined;

function getVolumeUsage(vol: object): VolumeUsage {
  let usage = volumeUsages.get(vol);
  if (!usage) {
    usage = { inodes: 0, links: 0, bytes: 0, nextIno: 0 };
    volumeUsages.set(vol, usage);
  }
  return usage;
}

function requireAcc(node: KNode): NodeAccounting {
  const acc = nodeAccountings.get(node);
  if (!acc) throw fault('EIO', 'Untracked inode');
  return acc;
}

function ensureInodeQuota(vol: object, deltaInodes: number, deltaLinks = deltaInodes): void {
  if (deltaInodes <= 0 && deltaLinks <= 0) return;
  const usage = getVolumeUsage(vol);
  const limit = resourceLimits().filesystem.maxInodes;
  if (deltaInodes > 0) {
    const attempted = usage.inodes + deltaInodes;
    if (attempted > limit)
      throw fault('ENOSPC', `Filesystem inode count exceeds ${limit} inode limit`, {
        kind: 'limit',
        limit,
        actual: attempted,
      });
  }
  // Extra hard links do not add inodes but do add reachable dentries that
  // memory, readdir and unrolled snapshots must bound.
  if (deltaLinks > 0) {
    const attempted = usage.links + deltaLinks;
    if (attempted > limit)
      throw fault('ENOSPC', `Filesystem inode count exceeds ${limit} inode limit`, {
        kind: 'limit',
        limit,
        actual: attempted,
      });
  }
}

function ensureByteQuota(vol: object, delta: number): void {
  if (delta <= 0) return;
  const usage = getVolumeUsage(vol);
  const limit = resourceLimits().filesystem.maxTotalBytes;
  const attempted = usage.bytes + delta;
  if (attempted > limit)
    throw fault('ENOSPC', `Filesystem storage exceeds ${limit} byte limit`, {
      kind: 'limit',
      limit,
      actual: attempted,
    });
}

function ensureDescriptorQuota(vol: { openFiles: number }): void {
  const limit = resourceLimits().filesystem.maxOpenDescriptors;
  if (vol.openFiles >= limit)
    throw fault('EMFILE', `Open file descriptors exceed ${limit} descriptor limit`, {
      kind: 'limit',
      limit,
      actual: vol.openFiles + 1,
    });
}

function syncNodeAccounting(acc: NodeAccounting): void {
  const live = acc.links > 0 || acc.fds > 0;
  if (live && !acc.counted) {
    acc.counted = true;
    acc.usage.inodes += 1;
    acc.usage.bytes += acc.bytes;
  } else if (!live && acc.counted) {
    acc.counted = false;
    acc.usage.inodes -= 1;
    acc.usage.bytes -= acc.bytes;
    acc.vol.deleteNode(acc.node);
  }
}

function attachSubtree(rootLink: KLink): void {
  const stack: KLink[] = [rootLink];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || reachableLinks.has(current)) continue;
    reachableLinks.add(current);
    const acc = nodeAccountings.get(current.getNode());
    if (acc) {
      acc.usage.links += 1;
      acc.links += 1;
      acc.attachedLinks.add(current);
      if (!acc.node.isDirectory()) acc.node._nlink = acc.links;
      syncNodeAccounting(acc);
    }
    for (const [name, child] of current.children.entries()) {
      if (name === '.' || name === '..' || !child) continue;
      stack.push(child);
    }
  }
}

function detachSubtree(rootLink: KLink): void {
  const stack: KLink[] = [rootLink];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || !reachableLinks.has(current)) continue;
    reachableLinks.delete(current);
    const acc = nodeAccountings.get(current.getNode());
    if (acc) {
      acc.usage.links -= 1;
      acc.links -= 1;
      acc.attachedLinks.delete(current);
      if (!acc.node.isDirectory()) acc.node._nlink = acc.links;
      syncNodeAccounting(acc);
    }
    for (const [name, child] of current.children.entries()) {
      if (name === '.' || name === '..' || !child) continue;
      stack.push(child);
    }
  }
}

function checkNodeGrow(acc: NodeAccounting, nextBytes: number): void {
  if (typeof nextBytes !== 'number' || !Number.isSafeInteger(nextBytes) || nextBytes < 0)
    throw makeFsError('EINVAL', 'write');
  const delta = nextBytes - acc.bytes;
  if (delta > 0 || !acc.counted) {
    const limit = resourceLimits().filesystem.maxTotalBytes;
    const attempted = acc.counted ? acc.usage.bytes + delta : acc.usage.bytes + nextBytes;
    if (attempted > limit)
      throw fault('ENOSPC', `Filesystem storage exceeds ${limit} byte limit`, {
        kind: 'limit',
        limit,
        actual: attempted,
      });
  }
  if (nextBytes > MAX_FILE_BYTES)
    throw fault('ENOSPC', `File size exceeds ${MAX_FILE_BYTES} byte hard limit`, {
      kind: 'limit',
      limit: MAX_FILE_BYTES,
      actual: nextBytes,
    });
}

function commitNodeBytes(acc: NodeAccounting, nextBytes: number): void {
  const delta = nextBytes - acc.bytes;
  if (acc.counted) acc.usage.bytes += delta;
  acc.bytes = nextBytes;
}

function reserveFile(acc: NodeAccounting, needed: number): Uint8Array {
  if (needed <= acc.buf.byteLength) return acc.buf;
  // Amortized growth with bounded slack so repeated small appends avoid
  // quadratic reallocation without inflating resident memory far past usage.
  const slack = Math.min(Math.max(64, Math.floor(needed / 4)), 4 * 1024 * 1024);
  let cap = Math.max(needed, acc.buf.byteLength * 2);
  if (cap > needed + slack) cap = needed + slack;
  if (cap > MAX_FILE_BYTES) cap = needed;
  const next = new Uint8Array(cap);
  if (acc.bytes > 0) next.set(acc.buf.subarray(0, acc.bytes), 0);
  acc.buf = next;
  return next;
}

function maybeCompact(acc: NodeAccounting): void {
  if (acc.bytes === 0) {
    if (acc.buf.byteLength > 0) acc.buf = EMPTY_BYTES;
    return;
  }
  const slack = acc.buf.byteLength - acc.bytes;
  if (slack > 64 && slack > Math.floor(acc.bytes / 2)) {
    try {
      acc.buf = acc.buf.slice(0, acc.bytes);
    } catch {
      // Leave uncompacted under memory pressure; callers still zero the tail.
    }
  }
}

function writeFileNode(acc: NodeAccounting, src: Uint8Array, pos: number): void {
  if (!acc.node.isFile()) throw makeFsError('EINVAL', 'write');
  if (
    !Number.isSafeInteger(pos) ||
    pos < 0 ||
    pos > MAX_FILE_BYTES ||
    pos + src.byteLength > MAX_FILE_BYTES
  ) {
    checkNodeGrow(acc, pos < 0 || !Number.isSafeInteger(pos) ? -1 : Number.MAX_SAFE_INTEGER);
    throw makeFsError('EINVAL', 'write');
  }
  const end = pos + src.byteLength;
  const next = Math.max(acc.bytes, end);
  checkNodeGrow(acc, next);
  // reserveFile allocates (the only throw point) before commit or any mutation.
  const backing = reserveFile(acc, next);
  if (pos > acc.bytes) backing.fill(0, acc.bytes, pos);
  if (src.byteLength > 0) backing.set(src, pos);
  commitNodeBytes(acc, next);
  touchNode(acc);
}

function truncateFileNode(acc: NodeAccounting, len: number): void {
  if (!acc.node.isFile()) throw makeFsError('EINVAL', 'ftruncate');
  checkNodeGrow(acc, len);
  const prevBytes = acc.bytes;
  if (len > prevBytes) {
    const backing = reserveFile(acc, len);
    backing.fill(0, prevBytes, len);
  }
  commitNodeBytes(acc, len);
  if (len < prevBytes && acc.bytes < acc.buf.byteLength) {
    maybeCompact(acc);
    if (acc.bytes < acc.buf.byteLength)
      acc.buf.fill(0, acc.bytes, Math.min(prevBytes, acc.buf.byteLength));
  }
  touchNode(acc);
}

const FS_EPOCH_BYTES = 8;
// Kernel-owned canonical 64-bit VFS change counter (starts at 1n; 0n is the
// uninitialized sentinel). Incremented synchronously on every volume mutation
// before the mutating syscall or host RPC replies.
let fsEpochCounter = 1n;

function isFsEpochBuffer(value: unknown): value is SharedArrayBuffer {
  return value instanceof SharedArrayBuffer && value.byteLength === FS_EPOCH_BYTES;
}

function bumpFsEpoch(): void {
  fsEpochCounter = BigInt.asUintN(64, fsEpochCounter + 1n);
  if (fsEpochCounter === 0n) fsEpochCounter = 1n;
  for (const proc of processes.values()) {
    if (proc.fsEpoch) Atomics.store(proc.fsEpoch, 0, fsEpochCounter);
  }
}

function touchNode(acc: NodeAccounting): void {
  const now = new Date();
  acc.node._mtime = now;
  acc.node._ctime = now;
  if (acc.vol === volume) bumpFsEpoch();
  fireChangeForNode(acc);
}

// memfs's Volume/Link/Node objects supply the tree primitives, but higher-level
// memfs filesystem operations (unbounded symlink walk, permissive open/write and
// slice-based truncate, mtime-on-getChild and ctime-on-atime) are bypassed in
// filesystem(). Single-user owner-bit permission semantics and monotonic tracked
// create/delete/attach are installed on the prototypes once.
function installKernelVolumePolicies() {
  const sample = new Volume() as unknown as KVol;
  const rootLink = sample.root;
  const linkProto = Object.getPrototypeOf(rootLink) as KLink;
  const nodeProto = Object.getPrototypeOf(rootLink.getNode()) as KNode & Record<string, unknown>;
  const volumeProto = Volume.prototype as unknown as KVol & Record<string, unknown>;

  nodeProto.canRead = function (this: KNode) {
    return (this.mode & 0o400) !== 0;
  };
  nodeProto.canWrite = function (this: KNode) {
    return (this.mode & 0o200) !== 0;
  };
  nodeProto.canExecute = function (this: KNode) {
    return (this.mode & 0o100) !== 0;
  };
  nodeProto.getSize = function (this: KNode) {
    const acc = nodeAccountings.get(this);
    if (acc) return this.isDirectory() ? 0 : acc.bytes;
    return this.buf ? this.buf.byteLength : 0;
  };
  Object.defineProperty(nodeProto, 'atime', {
    get(this: KNode) {
      return this._atime;
    },
    set(this: KNode, value: Date) {
      this._atime = value;
    },
    configurable: true,
  });

  // Defense-in-depth shims: real work goes through writeFileNode/truncateFileNode
  // directly and validates before mutating; these prevent any stray path from
  // desynchronizing acc.bytes from backing storage.
  nodeProto.write = function (
    this: KNode,
    buf: Uint8Array,
    off = 0,
    len?: number,
    pos = 0,
  ): number {
    if (!(buf instanceof Uint8Array)) throw makeFsError('EINVAL', 'write');
    const actualLen =
      len === undefined ? buf.byteLength - (typeof off === 'number' ? off : 0) : len;
    if (
      !Number.isSafeInteger(off) ||
      off < 0 ||
      !Number.isSafeInteger(actualLen) ||
      actualLen < 0 ||
      off + actualLen > buf.byteLength ||
      !Number.isSafeInteger(pos) ||
      pos < 0
    )
      throw makeFsError('EINVAL', 'write');
    if (actualLen === 0) return 0;
    writeFileNode(requireAcc(this), buf.subarray(off, off + actualLen), pos);
    return actualLen;
  };
  nodeProto.truncate = function (this: KNode, len = 0): void {
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0)
      throw makeFsError('EINVAL', 'ftruncate');
    truncateFileNode(requireAcc(this), len);
  };
  nodeProto.setBuffer = function (this: KNode, buf: Uint8Array): void {
    if (!(buf instanceof Uint8Array)) throw makeFsError('EINVAL', 'write');
    const acc = requireAcc(this);
    if (buf.byteLength < acc.bytes) truncateFileNode(acc, 0);
    if (buf.byteLength > 0) writeFileNode(acc, buf, 0);
    else touchNode(acc);
  };
  nodeProto.setString = function (this: KNode, str: string): void {
    if (typeof str !== 'string') throw makeFsError('EINVAL', 'write');
    (nodeProto.setBuffer as (this: KNode, b: Uint8Array) => void).call(
      this,
      utf8Encoder.encode(str),
    );
  };
  nodeProto.getBuffer = function (this: KNode): Uint8Array {
    if (!this.isFile()) throw makeFsError('EINVAL', 'read');
    this._atime = new Date();
    const acc = requireAcc(this);
    return Buffer.from(acc.buf.subarray(0, acc.bytes));
  };
  nodeProto.makeSymlink = function (this: KNode, target: string): void {
    if (typeof target !== 'string' || target.length === 0 || target.includes('\0'))
      throw makeFsError('EINVAL', 'symlink');
    const tBytes = Buffer.byteLength(target, 'utf8');
    if (tBytes > MAX_SYMLINK_BYTES) throw makeFsError('ENAMETOOLONG', 'symlink');
    const acc = requireAcc(this);
    checkNodeGrow(acc, tBytes);
    this.mode = S_IFLNK | 0o777;
    this.symlink = target;
    acc.buf = EMPTY_BYTES;
    commitNodeBytes(acc, tBytes);
  };

  linkProto.getChild = function (this: KLink, name: string) {
    return this.children.get(name);
  };

  linkProto.setChild = function (this: KLink, name: string, link?: KLink) {
    if (typeof name !== 'string' || name.length === 0 || name.includes('/') || name.includes('\0'))
      throw makeFsError('EINVAL', 'open');
    if (!link) throw makeFsError('EINVAL', 'open');
    const vol = this.vol as Partial<KVol>;
    if (name !== '.' && name !== '..') {
      if ((vol.root && link === vol.root) || link === this) throw makeFsError('EINVAL', 'rename');
      const existing = this.children.get(name);
      if (existing && existing !== link) this.deleteChild(existing);
      if (existing === link) return link;
    }
    this.children.set(name, link);
    link.parent = this;
    this.length++;
    if (link.getNode().isDirectory()) {
      link.children.set('..', this);
      this.getNode()._nlink++;
    }
    const tn = this.getNode();
    const now = new Date();
    tn._mtime = now;
    tn._ctime = now;
    if (name !== '.' && name !== '..' && reachableLinks.has(this)) attachSubtree(link);
    if (name !== '.' && name !== '..' && this.vol === volume) bumpFsEpoch();
    return link;
  };

  linkProto.deleteChild = function (this: KLink, link: KLink) {
    const vol = this.vol as Partial<KVol>;
    if ((vol.root && link === vol.root) || !link.name || link.name === '.' || link.name === '..')
      throw makeFsError('EBUSY', 'unlink');
    if (this.children.get(link.name) !== link) return;
    if (link.getNode().isDirectory()) {
      link.children.delete('..');
      this.getNode()._nlink--;
    }
    this.children.delete(link.name);
    this.length--;
    const tn = this.getNode();
    const now = new Date();
    tn._mtime = now;
    tn._ctime = now;
    if (link !== movingLink && reachableLinks.has(link)) detachSubtree(link);
    if (this.vol === volume) bumpFsEpoch();
  };

  volumeProto.deleteNode = function (this: KVol, node: KNode) {
    const acc = nodeAccountings.get(node);
    if (acc && (acc.links > 0 || acc.fds > 0)) return;
    if (acc) {
      if (acc.counted) {
        acc.counted = false;
        acc.usage.inodes -= 1;
        acc.usage.bytes -= acc.bytes;
      }
      acc.bytes = 0;
      acc.buf = EMPTY_BYTES;
    }
    node.buf = undefined;
    node.symlink = undefined;
    if (this.inodes[node.ino] === node) delete this.inodes[node.ino];
  };

  volumeProto.createNode = function (this: KVol, mode?: number) {
    ensureInodeQuota(this, 1, 0);
    const raw = mode === undefined ? S_IFREG | 0o666 : mode;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 0o177777)
      throw makeFsError('EINVAL', 'open');
    const kind = raw & S_IFMT;
    if (kind !== S_IFREG && kind !== S_IFDIR && kind !== S_IFLNK)
      throw makeFsError('EINVAL', 'open');
    const usage = getVolumeUsage(this);
    if (usage.nextIno >= Number.MAX_SAFE_INTEGER)
      throw fault('ENOSPC', 'Inode range exhausted', { kind: 'limit' });
    // Monotonic non-reused inos; `this.inodes` stays unpopulated so an unattached
    // node from any later mid-op throw before addChildLink cannot leak storage.
    const props = (this as unknown as { props: { Node: new (ino: number, m: number) => KNode } })
      .props;
    const node = new props.Node(++usage.nextIno, raw);
    node._birthtime = node._ctime;
    nodeAccountings.set(node, {
      vol: this,
      node,
      usage,
      links: 0,
      fds: 0,
      bytes: 0,
      buf: EMPTY_BYTES,
      counted: false,
      attachedLinks: new Set(),
    });
    return node;
  };

  volumeProto.walk = () => {
    throw fault('EIO', 'Unbounded volume walk is disabled');
  };
}
installKernelVolumePolicies();

function createTrackedVolume(): KVol {
  const created = new Volume() as unknown as KVol;
  created.maxFiles = Number.POSITIVE_INFINITY;
  // Detach root's self-parent installed by memfs dot bootstrapping so unguarded
  // upward traversals fail closed instead of spinning on root.
  created.root.parent = null;
  created.root.getNode()._nlink = 2;
  attachSubtree(created.root);
  return created;
}

function ensureDefaultTmpDir(vol: KVol): void {
  if (vol.root.children.has('tmp')) return;
  const usage = getVolumeUsage(vol);
  const maxInodes = resourceLimits().filesystem.maxInodes;
  if (usage.inodes >= maxInodes || usage.links >= maxInodes) return;
  vol.root.createChild('tmp', vol.createNode(S_IFDIR | 0o777));
}

let volume = createTrackedVolume();

function linkDepth(link: KLink): number {
  let depth = 0;
  let cur: KLink | null = link;
  while (cur && cur.parent && cur.name) {
    depth++;
    if (depth > MAX_PATH_DEPTH + 4) throw fault('EIO', 'Filesystem graph is cyclic or too deep');
    cur = cur.parent;
  }
  return depth;
}

function linkAbsPath(link: KLink): string {
  if (!link.parent || !link.name) return '/';
  const parts: string[] = [];
  let cur: KLink | null = link;
  let guard = 0;
  while (cur && cur.parent && cur.name) {
    if (++guard > MAX_PATH_DEPTH + 4) throw fault('EIO', 'Filesystem graph is cyclic or too deep');
    parts.push(cur.name);
    cur = cur.parent;
  }
  parts.reverse();
  return '/' + parts.join('/');
}

function hasRealChildren(link: KLink): boolean {
  for (const [nm, ch] of link.children) if (ch && nm !== '.' && nm !== '..') return true;
  return false;
}

function ensureCreatePathFits(parent: KLink, name: string, syscall: string, errPath: string): void {
  if (linkDepth(parent) + 1 > MAX_PATH_DEPTH) throw makeFsError('ENAMETOOLONG', syscall, errPath);
  const base = linkAbsPath(parent);
  const baseBytes = base === '/' ? 1 : Buffer.byteLength(base, 'utf8') + 1;
  if (baseBytes + Buffer.byteLength(name, 'utf8') > MAX_PATH_BYTES)
    throw makeFsError('ENAMETOOLONG', syscall, errPath);
}

interface KWatcher {
  link: KLink | null;
  targetNode: KNode | null;
  isDir: boolean;
  recursive: boolean;
  selfName: string | null;
  encoding: 'utf8' | 'buffer';
  closed: boolean;
  onEvent: (event: 'rename' | 'change', name: string | Uint8Array | null) => void;
}

const activeWatchers = new Set<KWatcher>();

function emitWatch(w: KWatcher, event: 'rename' | 'change', name: string | null): void {
  if (w.closed) return;
  try {
    w.onEvent(event, name !== null && w.encoding === 'buffer' ? utf8Encoder.encode(name) : name);
  } catch {
    // Listener implementations handle their own errors; isolate syscall success.
  }
}

function ancestorRels(parent: KLink, name: string): Map<KLink, string> {
  const rels = new Map<KLink, string>();
  let rel = name;
  let cur: KLink | null = parent;
  let guard = 0;
  while (cur && guard++ <= MAX_PATH_DEPTH + 4) {
    if (rels.has(cur)) break;
    rels.set(cur, rel);
    if (!cur.parent || !cur.name) break;
    rel = cur.name + '/' + rel;
    cur = cur.parent;
  }
  return rels;
}

function fireRename(
  parent: KLink,
  name: string,
  child: KLink,
  kind: 'add' | 'delete' | 'move-from' | 'move-to',
): void {
  if (activeWatchers.size === 0) return;
  const rels = ancestorRels(parent, name);
  const snap = [...activeWatchers];
  if (kind === 'delete' || kind === 'move-from') {
    for (const w of snap) {
      if (!w.closed && w.link === child) {
        if (kind === 'delete') {
          w.link = null;
          if (w.isDir) w.targetNode = null;
        }
        emitWatch(w, 'rename', w.selfName);
      }
    }
  }
  for (const w of snap) {
    if (w.closed || !w.link || !w.isDir) continue;
    const rel = rels.get(w.link);
    if (rel !== undefined && (w.link === parent || w.recursive)) emitWatch(w, 'rename', rel);
  }
}

function fireChangeForNode(acc: NodeAccounting): void {
  if (activeWatchers.size === 0) return;
  const snap = [...activeWatchers];
  const fired = new Set<KWatcher>();
  for (const w of snap) {
    if (!w.closed && w.targetNode === acc.node) {
      fired.add(w);
      emitWatch(w, 'change', w.selfName);
    }
  }
  for (const link of acc.attachedLinks) {
    if (!link.parent || !link.name) continue;
    const rels = ancestorRels(link.parent, link.name);
    for (const w of snap) {
      if (w.closed || !w.link || !w.isDir || fired.has(w)) continue;
      const rel = rels.get(w.link);
      if (rel !== undefined && (w.link === link.parent || w.recursive)) emitWatch(w, 'change', rel);
    }
  }
}

function addChildLink(parent: KLink, name: string, node: KNode): KLink {
  const link = parent.createChild(name, node);
  fireRename(parent, name, link, 'add');
  return link;
}

function unlinkOne(parent: KLink, link: KLink, fire: boolean): void {
  const node = link.getNode();
  const isDir = node.isDirectory();
  const nm = link.name;
  parent.deleteChild(link);
  if (isDir) {
    link.children.delete('.');
    node._nlink = 0;
  }
  node._ctime = new Date();
  if (fire) fireRename(parent, nm, link, 'delete');
}

function detachOverwrittenWatchers(link: KLink): void {
  if (activeWatchers.size === 0) return;
  for (const w of [...activeWatchers]) {
    if (!w.closed && w.link === link) {
      w.link = null;
      if (w.isDir) w.targetNode = null;
      emitWatch(w, 'rename', w.selfName);
    }
  }
}

function removeTree(topParent: KLink, topLink: KLink): void {
  // Detach any watchers targeting descendants up front, then unlink bottom-up
  // and emit a single delete for the top link so bulk rm -rf does not overflow
  // ancestor recursive watch queues synchronously.
  if (activeWatchers.size > 0) {
    const sub = new Set<KLink>();
    const q: KLink[] = [topLink];
    while (q.length > 0) {
      const c = q.pop()!;
      if (sub.has(c)) continue;
      sub.add(c);
      for (const [nm, ch] of c.children) if (ch && nm !== '.' && nm !== '..') q.push(ch);
    }
    sub.delete(topLink);
    if (sub.size > 0) {
      for (const w of [...activeWatchers]) {
        if (!w.closed && w.link && sub.has(w.link)) {
          w.link = null;
          if (w.isDir) w.targetNode = null;
          emitWatch(w, 'rename', w.selfName);
        }
      }
    }
  }
  const stack: Array<{ parent: KLink; link: KLink; expanded: boolean }> = [
    { parent: topParent, link: topLink, expanded: false },
  ];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (!frame.expanded && frame.link.getNode().isDirectory()) {
      frame.expanded = true;
      for (const [nm, ch] of frame.link.children) {
        if (ch && nm !== '.' && nm !== '..')
          stack.push({ parent: frame.link, link: ch, expanded: false });
      }
      continue;
    }
    stack.pop();
    unlinkOne(frame.parent, frame.link, frame.link === topLink);
  }
}

function renameLinkInTree(link: KLink, oldParent: KLink, newParent: KLink, newName: string): void {
  // Prepare and validate iterative step updates before deleteChild so no deep
  // recursive setter overflow or allocation failure can occur mid-move and
  // leave the subtree orphaned with phantom counted quota.
  const updates: Array<{ l: KLink; steps: string[] }> = [];
  const stack: Array<{ l: KLink; steps: string[] }> = [
    { l: link, steps: [...newParent._steps, newName] },
  ];
  const seen = new Set<KLink>();
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (seen.has(f.l)) throw fault('EIO', 'Filesystem graph contains a cycle');
    seen.add(f.l);
    updates.push(f);
    for (const [nm, ch] of f.l.children) {
      if (ch && nm !== '.' && nm !== '..') stack.push({ l: ch, steps: [...f.steps, ch.name] });
    }
  }
  const prevMoving = movingLink;
  movingLink = link;
  try {
    oldParent.deleteChild(link);
    link.name = newName;
    for (const u of updates) u.l._steps = u.steps;
    newParent.setChild(newName, link);
    link.getNode()._ctime = new Date();
  } finally {
    movingLink = prevMoving;
  }
}

function invalidNullPath(arg: string): Error {
  return Object.assign(
    new TypeError(`The argument '${arg}' must be a string or Uint8Array without null bytes`),
    { code: 'ERR_INVALID_ARG_VALUE' },
  );
}

function normalizePathArg(value: unknown, syscall: string, forTarget = false): string {
  const cap = forTarget ? MAX_SYMLINK_BYTES : MAX_PATH_BYTES;
  const label = forTarget ? 'target' : 'path';
  let str: string;
  if (typeof value === 'string') {
    str = value;
  } else if (value instanceof Uint8Array) {
    if (value.byteLength > cap) throw makeFsError('ENAMETOOLONG', syscall);
    for (let i = 0; i < value.byteLength; i++) if (value[i] === 0) throw invalidNullPath(label);
    str = Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
  } else {
    throw invalidArgType(`The "${label}" argument must be of type string or Uint8Array`);
  }
  if (str.includes('\0')) throw invalidNullPath(label);
  if (str.length === 0) throw makeFsError('ENOENT', syscall, '');
  if (!forTarget && !str.startsWith('/')) str = '/' + str;
  if (str.length > cap || Buffer.byteLength(str, 'utf8') > cap)
    throw makeFsError('ENAMETOOLONG', syscall, str.length > 256 ? str.slice(0, 256) + '...' : str);
  return str;
}

interface PathResult {
  link: KLink | undefined;
  parent: KLink;
  name: string;
  isDot: '' | '.' | '..' | '/';
  trailingSlash: boolean;
}

function pushSegsReversed(work: string[], p: string): number {
  const parts = p.split('/').filter(Boolean);
  for (let i = parts.length - 1; i >= 0; i--) work.push(parts[i]!);
  return parts.length;
}

/**
 * Bounded single-pass path walk used for every syscall, including unfollowing
 * dentry operations, so intermediate loops, missing `..` targets and non-dir
 * components are all diagnosed deterministically without host infinite hangs or
 * preflight-vs-fallthrough lexical disagreement. Returns an errno code string
 * on failure so callers that suppress misses avoid constructing an Error.
 */
function tryLookupPath(
  absPath: string,
  followFinal: boolean,
  slashForcesFollow: boolean,
  enforceTrailingDir: boolean,
  allowMissing: boolean,
  creatTrailingEisdir: boolean,
): PathResult | string {
  const root = volume.root;
  let trailingSlash = absPath.endsWith('/') && absPath !== '/';
  const effFollow = followFinal || (slashForcesFollow && trailingSlash);
  const work: string[] = [];
  if (pushSegsReversed(work, absPath) === 0)
    return { link: root, parent: root, name: '', isDot: '/', trailingSlash: true };
  let curr = root;
  let links = 0;
  let ops = 0;
  while (work.length > 0) {
    if (++ops > 200000) return 'ELOOP';
    const seg = work.pop()!;
    if (!curr.getNode().canExecute()) return 'EACCES';
    const last = work.length === 0;
    if (seg === '.') {
      if (last) return { link: curr, parent: curr, name: '', isDot: '.', trailingSlash: true };
      continue;
    }
    if (seg === '..') {
      const up = curr === root || !curr.parent ? root : curr.parent;
      if (last) return { link: up, parent: up, name: '', isDot: '..', trailingSlash: true };
      curr = up;
      continue;
    }
    if (last && trailingSlash && creatTrailingEisdir) return 'EISDIR';
    const child = curr.children.get(seg);
    if (!child) {
      if (last && allowMissing)
        return { link: undefined, parent: curr, name: seg, isDot: '', trailingSlash };
      return 'ENOENT';
    }
    const cnode = child.getNode();
    if (cnode.isSymlink() && (!last || effFollow)) {
      if (++links > MAX_SYMLINK_HOPS) return 'ELOOP';
      const target = cnode.symlink;
      if (typeof target !== 'string' || target.length === 0 || target.includes('\0'))
        return 'ENOENT';
      if (last && target.endsWith('/')) trailingSlash = true;
      const pushed = pushSegsReversed(work, target);
      if (target.startsWith('/')) curr = root;
      if (last && pushed === 0)
        return { link: root, parent: root, name: '', isDot: '/', trailingSlash: true };
      continue;
    }
    if (last) {
      if (trailingSlash && enforceTrailingDir && !cnode.isDirectory()) return 'ENOTDIR';
      return { link: child, parent: curr, name: seg, isDot: '', trailingSlash };
    }
    if (!cnode.isDirectory()) return 'ENOTDIR';
    curr = child;
  }
  return { link: curr, parent: curr, name: '', isDot: '/', trailingSlash: true };
}

function lookupPath(
  absPath: string,
  followFinal: boolean,
  slashForcesFollow: boolean,
  enforceTrailingDir: boolean,
  allowMissing: boolean,
  creatTrailingEisdir: boolean,
  syscall: string,
  errPath: string,
): PathResult {
  const res = tryLookupPath(
    absPath,
    followFinal,
    slashForcesFollow,
    enforceTrailingDir,
    allowMissing,
    creatTrailingEisdir,
  );
  if (typeof res === 'string') throw makeFsError(res, syscall, errPath);
  return res;
}

function startKernelWatch(
  absPath: string,
  recursive: boolean,
  encoding: 'utf8' | 'buffer',
  onEvent: KWatcher['onEvent'],
): KWatcher {
  const res = lookupPath(absPath, true, true, true, false, false, 'watch', absPath);
  const link = res.link!;
  const parts = absPath.split('/').filter(Boolean);
  const selfName = parts.length > 0 ? parts[parts.length - 1]! : null;
  const node = link.getNode();
  if (!node.canRead()) throw makeFsError('EACCES', 'watch', absPath);
  const watcher: KWatcher = {
    link,
    targetNode: node,
    isDir: node.isDirectory(),
    recursive,
    selfName,
    encoding,
    closed: false,
    onEvent,
  };
  activeWatchers.add(watcher);
  return watcher;
}

function closeKernelWatch(w: KWatcher): void {
  w.closed = true;
  w.link = null;
  w.targetNode = null;
  activeWatchers.delete(w);
}

const hostWatchers = new Map<string, () => void>();

function hostWatch(token: unknown, filename: unknown, recursive: unknown, port: MessagePort) {
  if (
    typeof token !== 'string' ||
    token.length > 128 ||
    typeof filename !== 'string' ||
    typeof recursive !== 'boolean' ||
    !filename.startsWith('/')
  )
    throw fault('EINVAL', 'Invalid host watcher');
  const abs = normalizePathArg(filename, 'watch');
  if (hostWatchers.has(token)) throw fault('EEXIST', 'Watcher is already registered');
  const hostWatcherLimit = resourceLimits().filesystem.hostWatchers;
  if (hostWatchers.size >= hostWatcherLimit)
    throw fault('E2BIG', 'Watcher limit exceeded', {
      limit: hostWatcherLimit,
      actual: hostWatchers.size,
    });
  const queue: Array<{ event: string; filename: string | null; bytes: number }> = [];
  let bytes = 0;
  let credit = false;
  let ended = false;
  const flush = () => {
    if (!credit || !queue.length || ended) return;
    const change = queue.shift();
    if (!change) return;
    credit = false;
    bytes -= change.bytes;
    port.postMessage({
      version: VERSION,
      type: 'event',
      event: change.event,
      filename: change.filename,
    });
  };
  const box: { w?: KWatcher } = {};
  const close = () => {
    if (ended) return;
    ended = true;
    if (box.w) closeKernelWatch(box.w);
    hostWatchers.delete(token);
    queue.length = 0;
    bytes = 0;
    port.onmessage = null;
    port.close();
  };
  const fail = (error: unknown) => {
    if (ended) return;
    port.postMessage({ version: VERSION, type: 'error', error: errorRecord(error) });
    close();
  };
  box.w = startKernelWatch(abs, recursive, 'utf8', (event, name) => {
    if (ended) return;
    const fname = typeof name === 'string' ? name : null;
    const length = fname === null ? 0 : Buffer.byteLength(fname, 'utf8');
    if (
      queue.length >= resourceLimits().filesystem.watchQueueEvents ||
      bytes + length > resourceLimits().filesystem.watchQueueBytes
    ) {
      fail(fault('E2BIG', 'Filesystem watch consumer fell behind'));
      return;
    }
    queue.push({ event, filename: fname, bytes: length });
    bytes += length;
    flush();
  });
  port.onmessage = (message: MessageEvent<unknown>) => {
    const data = message.data;
    if (
      !record(data) ||
      data.version !== VERSION ||
      (data.type !== 'next' && data.type !== 'close')
    ) {
      fail(fault('EPROTO', 'Invalid watcher request'));
      return;
    }
    if (data.type === 'close') close();
    else {
      credit = true;
      flush();
    }
  };
  hostWatchers.set(token, close);
}

function snapshotTooBig(limit: number, actual: number): Error {
  return fault('E2BIG', 'Snapshot exceeds 128 MiB', { limit, actual });
}

function snapshot(): FilesystemSnapshot {
  // Walk links and node storage directly so chmod 000 files or unsearchable
  // subtrees installed by guest code cannot wedge host snapshots/checkpoints.
  const maxEntries = resourceLimits().snapshot.entries;
  const maxBytes = resourceLimits().snapshot.bytes;
  const entries: SnapshotEntry[] = [];
  let bytes = 0;
  const stack: Array<{ link: KLink; abs: string }> = [{ link: volume.root, abs: '/' }];
  const visited = new Set<KLink>();
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (visited.has(frame.link)) throw fault('EPROTO', 'Filesystem graph contains a cycle');
    visited.add(frame.link);
    if (entries.length >= maxEntries)
      throw fault('E2BIG', 'Snapshot has too many entries', {
        limit: maxEntries,
        actual: entries.length + 1,
      });
    if (frame.abs.includes('\0')) throw fault('EPROTO', 'Invalid snapshot path');
    const pBytes = Buffer.byteLength(frame.abs, 'utf8');
    if (pBytes > MAX_PATH_BYTES) throw fault('E2BIG', 'Snapshot path exceeds limit');
    bytes += pBytes;
    if (bytes > maxBytes) throw snapshotTooBig(maxBytes, bytes);
    const nd = frame.link.getNode();
    if (nd.isDirectory()) {
      entries.push({ path: frame.abs, type: 'directory', mode: nd.mode & 0o7777 });
      const names: string[] = [];
      for (const [nm, ch] of frame.link.children) {
        if (typeof nm !== 'string' || nm.length === 0 || nm.includes('/') || nm.includes('\0'))
          throw fault('EPROTO', 'Malformed directory entry');
        if (nm === '.' || nm === '..') continue;
        if (!ch) throw fault('EPROTO', 'Malformed directory entry');
        names.push(nm);
      }
      names.sort();
      for (let i = names.length - 1; i >= 0; i--) {
        const nm = names[i]!;
        stack.push({
          link: frame.link.children.get(nm)!,
          abs: frame.abs === '/' ? '/' + nm : frame.abs + '/' + nm,
        });
      }
    } else if (nd.isSymlink()) {
      const target = nd.symlink;
      if (typeof target !== 'string' || target.length === 0 || target.includes('\0'))
        throw fault('EPROTO', 'Malformed symbolic link');
      const tBytes = Buffer.byteLength(target, 'utf8');
      if (tBytes > MAX_SYMLINK_BYTES) throw fault('E2BIG', 'Snapshot symlink target exceeds limit');
      bytes += tBytes;
      if (bytes > maxBytes) throw snapshotTooBig(maxBytes, bytes);
      entries.push({ path: frame.abs, type: 'symlink', target });
    } else if (nd.isFile()) {
      const acc = nodeAccountings.get(nd);
      const sz = acc ? acc.bytes : 0;
      bytes += sz;
      if (bytes > maxBytes) throw snapshotTooBig(maxBytes, bytes);
      entries.push({
        path: frame.abs,
        type: 'file',
        mode: nd.mode & 0o7777,
        data: acc && sz > 0 ? acc.buf.slice(0, sz) : new Uint8Array(0),
      });
    } else {
      throw fault('ENOSYS', 'Snapshot entry type is unsupported');
    }
  }
  return parseSnapshot({ version: 1, entries }, maxEntries, maxBytes);
}

function restore(value: unknown) {
  if (
    processes.size ||
    listeners.size ||
    hostWatchers.size ||
    activeWatchers.size ||
    volume.openFiles > 0 ||
    Object.keys(volume.fds).length
  )
    throw fault('EBUSY', 'Stop all processes before restoring a snapshot');
  const snap = parseSnapshot(
    value,
    resourceLimits().snapshot.entries,
    resourceLimits().snapshot.bytes,
  );
  const maxInodes = resourceLimits().filesystem.maxInodes;
  if (snap.entries.length > maxInodes)
    throw fault('ENOSPC', `Filesystem inode count exceeds ${maxInodes} inode limit`, {
      kind: 'limit',
      limit: maxInodes,
      actual: snap.entries.length,
    });
  let snapshotBytes = 0;
  for (const entry of snap.entries) {
    if (entry.type === 'file') snapshotBytes += entry.data.byteLength;
    else if (entry.type === 'symlink') snapshotBytes += Buffer.byteLength(entry.target, 'utf8');
  }
  const maxBytes = resourceLimits().filesystem.maxTotalBytes;
  if (snapshotBytes > maxBytes)
    throw fault('ENOSPC', `Filesystem storage exceeds ${maxBytes} byte limit`, {
      kind: 'limit',
      limit: maxBytes,
      actual: snapshotBytes,
    });
  // Populate a private candidate volume via permission-agnostic createChild so
  // locked-down ancestor modes do not self-block deeper entries regardless of order.
  const candidate = createTrackedVolume();
  const dirMap = new Map<string, KLink>();
  dirMap.set('/', candidate.root);
  const entries = [...snap.entries].sort((a, b) => a.path.length - b.path.length);
  for (const entry of entries) {
    if (entry.path === '/') {
      if (entry.type !== 'directory') throw fault('EINVAL', 'Invalid snapshot root');
      candidate.root.getNode().mode = S_IFDIR | (entry.mode & 0o7777);
      continue;
    }
    const slash = entry.path.lastIndexOf('/');
    const pp = slash === 0 ? '/' : entry.path.slice(0, slash);
    const nm = entry.path.slice(slash + 1);
    const parent = dirMap.get(pp);
    if (!parent || !nm || nm === '.' || nm === '..' || parent.children.has(nm))
      throw fault('EINVAL', 'Invalid snapshot tree');
    if (entry.type === 'directory') {
      const nd = candidate.createNode(S_IFDIR | (entry.mode & 0o7777));
      dirMap.set(entry.path, parent.createChild(nm, nd));
    } else if (entry.type === 'symlink') {
      const nd = candidate.createNode(S_IFLNK | 0o777);
      nd.symlink = entry.target;
      requireAcc(nd).bytes = Buffer.byteLength(entry.target, 'utf8');
      parent.createChild(nm, nd);
    } else {
      const nd = candidate.createNode(S_IFREG | (entry.mode & 0o7777));
      if (entry.data.byteLength > 0) {
        const acc = requireAcc(nd);
        acc.buf = new Uint8Array(entry.data);
        acc.bytes = acc.buf.byteLength;
      }
      parent.createChild(nm, nd);
    }
  }
  ensureDefaultTmpDir(candidate);
  volume = candidate;
  bumpFsEpoch();
}

type InputPipe = {
  chunks: Uint8Array[];
  offset: number;
  tailSize: number;
  size: number;
  ended: boolean;
  consumed: number;
  eofPositions: number[];
  terminal?: TerminalInput;
  blocked?: boolean;
  writerPid?: number;
};
type NonFileStamp = {
  atimeMs: number;
  mtimeMs: number;
  ctimeMs: number;
  birthtimeMs: number;
};
type KernelDescriptor =
  | { kind: 'file'; memfsFd: number }
  | ({ kind: 'stdin'; pipe: InputPipe; tty: boolean } & NonFileStamp)
  | ({ kind: 'output'; stream: 'stdout' | 'stderr'; tty: boolean } & NonFileStamp);

interface QueuedWatchEvent {
  event: 'rename' | 'change';
  filename: string | Uint8Array | null;
  key: string | null;
  bytes: number;
}
interface ProcessWatch {
  id: number;
  base: KWatcher;
  inflight: number;
  inflightBytes: number[];
  queue: Map<string | null, QueuedWatchEvent>;
}
interface ProcState {
  port: MessagePort;
  fds: Map<number, KernelDescriptor>;
  fileStdio: Set<number>;
  watchers: Map<number, ProcessWatch>;
  watchPendingEvents: number;
  watchPendingBytes: number;
  input: InputPipe;
  inputWriter: boolean;
  flow?: Int32Array;
  fsEpoch?: BigUint64Array;
  disposeTransport: () => void;
}

const processes = new Map<number, ProcState>();
// memfs descriptors live in the low signed-32-bit range. Private pending-spawn
// aliases use a disjoint range above ALIAS_BASE in their owning process table.
let nextDescriptorAlias = ALIAS_BASE;
const listeners = new Map<number, number>();
const allowed = new Set([
  'constants',
  'accessSync',
  'readFileSync',
  'writeFileSync',
  'appendFileSync',
  'copyFileSync',
  'chmodSync',
  'fchmodSync',
  'statSync',
  'statfsSync',
  'lstatSync',
  'mkdirSync',
  'readdirSync',
  'renameSync',
  'unlinkSync',
  'rmdirSync',
  'rmSync',
  'existsSync',
  'realpathSync',
  'readlinkSync',
  'symlinkSync',
  'openSync',
  'closeSync',
  'readSync',
  'writeSync',
  'fstatSync',
  'ftruncateSync',
  'lseekSync',
  'linkSync',
  'utimesSync',
  'lutimesSync',
  'futimesSync',
]);

let nextMemfsFd = 10;
function allocateFd(link: KLink, node: KNode, flags: number): number {
  let fd = nextMemfsFd;
  if (fd < 10 || fd > 0x7ffffff0) fd = 10;
  const start = fd;
  while (volume.fds[fd]) {
    fd++;
    if (fd > 0x7ffffff0) fd = 10;
    if (fd === start) throw makeFsError('EMFILE', 'open');
  }
  nextMemfsFd = fd + 1;
  // POSIX open starts f_pos at 0 even for O_APPEND; append is enforced per write.
  volume.fds[fd] = { link, node, flags, fd, position: 0 };
  volume.openFiles++;
  const acc = nodeAccountings.get(node);
  if (acc) {
    acc.fds += 1;
    syncNodeAccounting(acc);
  }
  return fd;
}

function freeFd(fd: number): void {
  const file = volume.fds[fd];
  if (!file) return;
  delete volume.fds[fd];
  volume.openFiles--;
  const acc = nodeAccountings.get(file.node);
  if (acc) {
    acc.fds -= 1;
    syncNodeAccounting(acc);
  }
}

function resolveFd(
  owner: ProcState | undefined,
  raw: unknown,
  syscall: string,
  allowAlias = false,
): { descriptor: number; desc: KernelDescriptor } {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0 || Object.is(raw, -0))
    throw makeFsError('EBADF', syscall);
  if (!allowAlias && raw >= ALIAS_BASE) throw makeFsError('EBADF', syscall);
  const desc = owner?.fds.get(raw);
  if (!desc) throw makeFsError('EBADF', syscall);
  if (desc.kind === 'file' && !volume.fds[desc.memfsFd]) throw makeFsError('EBADF', syscall);
  return { descriptor: raw, desc };
}

function normalizeCursor(pos: unknown): number {
  if (typeof pos === 'number' && Number.isSafeInteger(pos) && pos >= 0) return pos;
  return 0;
}

function buildStat(node: KNode, bigint: boolean): Record<string, unknown> {
  const acc = nodeAccountings.get(node);
  const size = node.isDirectory() ? 0 : acc ? acc.bytes : 0;
  const blocks = size === 0 ? 0 : Math.ceil(size / 512);
  const safeMs = (d: Date): number => {
    const t = d.getTime();
    return Number.isFinite(t) ? Math.trunc(t) : 0;
  };
  const atimeMs = safeMs(node._atime);
  const mtimeMs = safeMs(node._mtime);
  const ctimeMs = safeMs(node._ctime);
  const birthtimeMs = safeMs(node._birthtime ?? node._ctime);
  const nlink = Math.max(0, node._nlink);
  if (bigint) {
    const aMs = BigInt(atimeMs);
    const mMs = BigInt(mtimeMs);
    const cMs = BigInt(ctimeMs);
    const bMs = BigInt(birthtimeMs);
    return {
      dev: 0n,
      ino: BigInt(node.ino),
      mode: BigInt(node.mode),
      nlink: BigInt(nlink),
      uid: 1000n,
      gid: 1000n,
      rdev: 0n,
      blksize: 4096n,
      blocks: BigInt(blocks),
      size: BigInt(size),
      atimeMs: aMs,
      mtimeMs: mMs,
      ctimeMs: cMs,
      birthtimeMs: bMs,
      atimeNs: aMs * 1_000_000n,
      mtimeNs: mMs * 1_000_000n,
      ctimeNs: cMs * 1_000_000n,
      birthtimeNs: bMs * 1_000_000n,
    };
  }
  return {
    dev: 0,
    ino: node.ino,
    mode: node.mode,
    nlink,
    uid: 1000,
    gid: 1000,
    rdev: 0,
    blksize: 4096,
    blocks,
    size,
    atimeMs,
    mtimeMs,
    ctimeMs,
    birthtimeMs,
  };
}

function fstatNonFile(desc: Exclude<KernelDescriptor, { kind: 'file' }>, bigint: boolean) {
  const mode = (desc.tty ? 0o020000 : 0o010000) | 0o600;
  const safe = (v: number) => (Number.isFinite(v) && Math.abs(v) <= 8.64e15 ? Math.trunc(v) : 0);
  const aN = safe(desc.atimeMs);
  const mN = safe(desc.mtimeMs);
  const cN = safe(desc.ctimeMs);
  const bN = safe(desc.birthtimeMs);
  const atime = new Date(aN);
  const mtime = new Date(mN);
  const ctime = new Date(cN);
  const birthtime = new Date(bN);
  if (bigint) {
    const atimeMs = BigInt(aN);
    const mtimeMs = BigInt(mN);
    const ctimeMs = BigInt(cN);
    const birthtimeMs = BigInt(bN);
    return {
      dev: 0n,
      ino: 0n,
      mode: BigInt(mode),
      nlink: 1n,
      uid: 1000n,
      gid: 1000n,
      rdev: 0n,
      blksize: 4096n,
      blocks: 0n,
      size: 0n,
      atimeMs,
      mtimeMs,
      ctimeMs,
      birthtimeMs,
      atimeNs: atimeMs * 1_000_000n,
      mtimeNs: mtimeMs * 1_000_000n,
      ctimeNs: ctimeMs * 1_000_000n,
      birthtimeNs: birthtimeMs * 1_000_000n,
      atime,
      mtime,
      ctime,
      birthtime,
    };
  }
  return {
    dev: 0,
    ino: 0,
    mode,
    nlink: 1,
    uid: 1000,
    gid: 1000,
    rdev: 0,
    blksize: 4096,
    blocks: 0,
    size: 0,
    atimeMs: aN,
    mtimeMs: mN,
    ctimeMs: cN,
    birthtimeMs: bN,
    atime,
    mtime,
    ctime,
    birthtime,
  };
}

function pipeReadableBytes(pipe: InputPipe): number {
  if (pipe.eofPositions.length > 0)
    return Math.min(pipe.size, Math.max(0, pipe.eofPositions[0]! - pipe.consumed));
  return pipe.size;
}

function consumeLeadingEof(pipe: InputPipe): boolean {
  if (pipe.eofPositions.length > 0 && pipe.eofPositions[0]! <= pipe.consumed) {
    pipe.eofPositions.shift();
    if (pipe.eofPositions.length === 0) pipe.consumed = 0;
    return true;
  }
  return false;
}

function drainInputPipe(pipe: InputPipe, maxBytes: number): Uint8Array {
  const result = new Uint8Array(Math.min(maxBytes, pipeReadableBytes(pipe)));
  let written = 0;
  while (written < result.length) {
    const first = pipe.chunks[0];
    if (!first) throw fault('EPROTO', 'Missing input chunk');
    const available = pipe.chunks.length === 1 ? pipe.tailSize : first.length;
    const count = Math.min(available - pipe.offset, result.length - written);
    result.set(first.subarray(pipe.offset, pipe.offset + count), written);
    written += count;
    pipe.offset += count;
    if (pipe.offset === available) {
      pipe.chunks.shift();
      pipe.offset = 0;
    }
  }
  pipe.size -= result.length;
  if (pipe.chunks.length === 0) pipe.tailSize = 0;
  if (pipe.eofPositions.length > 0) pipe.consumed += result.length;
  else pipe.consumed = 0;
  maybeNotifyDrain(pipe);
  return result;
}

function maybeNotifyDrain(pipe: InputPipe): void {
  if (!pipe.blocked || pipe.writerPid === undefined) return;
  const low = Math.floor(resourceLimits().child.pipeBytes / 2);
  if (pipe.size <= low || pipe.ended || !pipeHasOpenReader(pipe)) {
    pipe.blocked = false;
    self.postMessage({ type: 'stdin-drain', version: VERSION, pid: pipe.writerPid });
  }
}

function lseekDescriptor(pid: number, args: unknown[]): number {
  const owner = processes.get(pid);
  if (pid !== 0 && !owner) throw fault('ESRCH', 'Process exited');
  const [rawFd, rawOffset, rawWhence = SEEK_SET] = args;
  const { desc } = resolveFd(owner, rawFd, 'lseek');
  if (desc.kind !== 'file') throw makeFsError('ESPIPE', 'lseek');
  const file = volume.fds[desc.memfsFd]!;
  let offset: bigint;
  if (typeof rawOffset === 'bigint') offset = rawOffset;
  else if (typeof rawOffset === 'number' && Number.isSafeInteger(rawOffset))
    offset = BigInt(rawOffset);
  else throw makeFsError('EINVAL', 'lseek');
  let base: number;
  if (rawWhence === SEEK_SET) base = 0;
  else if (rawWhence === SEEK_CUR) base = normalizeCursor(file.position);
  else if (rawWhence === SEEK_END) base = file.node.isFile() ? requireAcc(file.node).bytes : 0;
  else throw makeFsError('EINVAL', 'lseek');
  const nextBig = BigInt(base) + offset;
  if (nextBig < 0n || nextBig > BigInt(Number.MAX_SAFE_INTEGER))
    throw makeFsError('EINVAL', 'lseek');
  const next = Number(nextBig);
  file.position = next;
  return next;
}

const STRING_FLAGS: Record<string, number> = {
  r: O_RDONLY,
  rs: O_RDONLY | O_SYNC,
  sr: O_RDONLY | O_SYNC,
  'r+': O_RDWR,
  'rs+': O_RDWR | O_SYNC,
  'sr+': O_RDWR | O_SYNC,
  w: O_WRONLY | O_CREAT | O_TRUNC,
  wx: O_WRONLY | O_CREAT | O_TRUNC | O_EXCL,
  xw: O_WRONLY | O_CREAT | O_TRUNC | O_EXCL,
  'w+': O_RDWR | O_CREAT | O_TRUNC,
  'wx+': O_RDWR | O_CREAT | O_TRUNC | O_EXCL,
  'xw+': O_RDWR | O_CREAT | O_TRUNC | O_EXCL,
  a: O_WRONLY | O_APPEND | O_CREAT,
  ax: O_WRONLY | O_APPEND | O_CREAT | O_EXCL,
  xa: O_WRONLY | O_APPEND | O_CREAT | O_EXCL,
  as: O_WRONLY | O_APPEND | O_CREAT | O_SYNC,
  sa: O_WRONLY | O_APPEND | O_CREAT | O_SYNC,
  'a+': O_RDWR | O_APPEND | O_CREAT,
  'ax+': O_RDWR | O_APPEND | O_CREAT | O_EXCL,
  'xa+': O_RDWR | O_APPEND | O_CREAT | O_EXCL,
  'as+': O_RDWR | O_APPEND | O_CREAT | O_SYNC,
  'sa+': O_RDWR | O_APPEND | O_CREAT | O_SYNC,
};

function parseFlags(value: unknown, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'string') {
    // Reject `577`-style numeric reverse lookups and unknown modes strictly.
    if (Object.prototype.hasOwnProperty.call(STRING_FLAGS, value)) return STRING_FLAGS[value]!;
    throw Object.assign(new TypeError(`Unknown file open flag: ${value}`), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0x7fffffff)
      throw Object.assign(new RangeError('The value of "flags" is out of range'), {
        code: 'ERR_OUT_OF_RANGE',
      });
    if ((value & ~KNOWN_OPEN_FLAGS) !== 0 || (value & 3) === 3) throw makeFsError('EINVAL', 'open');
    return value;
  }
  throw invalidArgType('The "flags" argument must be of type string or integer');
}

function parseKernelMode(value: unknown, fallback: number): number {
  if (value === undefined) return fallback & 0o7777;
  let num: number;
  if (typeof value === 'string') {
    if (!/^[0-7]+$/.test(value))
      throw Object.assign(new TypeError("The argument 'mode' is invalid"), {
        code: 'ERR_INVALID_ARG_VALUE',
      });
    num = Number.parseInt(value, 8);
  } else if (typeof value === 'number') {
    num = value;
  } else {
    throw invalidArgType('The "mode" argument must be of type number or string');
  }
  if (!Number.isInteger(num) || num < 0 || num > 0xffffffff)
    throw Object.assign(
      new RangeError(
        'The value of "mode" is out of range. It must be an integer >= 0 && <= 4294967295',
      ),
      { code: 'ERR_OUT_OF_RANGE' },
    );
  // Mask out any embedded S_IF* bits: callers supply permissions, syscall picks type.
  return num & 0o7777;
}

function parseEncodingForData(value: unknown): BufferEncoding {
  if (typeof value !== 'string' || !Buffer.isEncoding(value))
    throw Object.assign(new TypeError(`The argument 'encoding' is invalid encoding`), {
      code: 'ERR_INVALID_ARG_VALUE',
    });
  return value;
}

function parseStringEncodingOpt(opt: unknown): string {
  let enc: unknown = 'utf8';
  if (opt !== undefined && opt !== null) {
    if (typeof opt === 'string') enc = opt;
    else if (record(opt)) {
      if (opt.encoding !== undefined && opt.encoding !== null) enc = opt.encoding;
    } else throw invalidArgType('The "options" argument must be a string or object');
  }
  if (enc === 'buffer') return 'buffer';
  return parseEncodingForData(enc);
}

function encodeStr(str: string, enc: string): string | Uint8Array {
  if (enc === 'utf8' || enc === 'utf-8') return str;
  if (enc === 'buffer') return utf8Encoder.encode(str);
  return Buffer.from(str, 'utf8').toString(enc as BufferEncoding);
}

function encodedReplyBytes(value: string | Uint8Array): number {
  if (typeof value !== 'string') return value.byteLength;
  const utf8 = Buffer.byteLength(value, 'utf8');
  // Lone surrogates use UTF-16 framing (2 bytes per code unit), which can exceed utf8 bytes.
  return /[\ud800-\udfff]/.test(value) ? Math.max(utf8, value.length * 2) : utf8;
}

function guestMaxPayloadBytes(): number {
  const fsLimits = resourceLimits().filesystem;
  return (
    Math.max(
      CAPACITY,
      fsLimits.descriptorReadBytes,
      fsLimits.descriptorWriteBytes,
      fsLimits.fileReadBytes,
    ) + SYSCALL_FRAMING_SLACK
  );
}

function parsePosition(rp: unknown, syscall: string): number | null {
  if (rp === null || rp === undefined || rp === -1 || rp === -1n) return null;
  if (typeof rp === 'bigint') {
    if (rp < 0n || rp > BigInt(Number.MAX_SAFE_INTEGER)) throw makeFsError('EINVAL', syscall);
    return Number(rp);
  }
  if (typeof rp === 'number' && Number.isSafeInteger(rp) && rp >= 0) return rp;
  throw makeFsError('EINVAL', syscall);
}

type OpenPlan =
  | { kind: 'existing'; link: KLink; node: KNode }
  | { kind: 'create'; parent: KLink; name: string; mode: number };

function planOpen(abs: string, flags: number, mode: number): OpenPlan {
  const creat = (flags & O_CREAT) !== 0;
  const excl = creat && (flags & O_EXCL) !== 0;
  const nofollow = (flags & O_NOFOLLOW) !== 0;
  if (creat && (flags & O_DIRECTORY) !== 0) throw makeFsError('EINVAL', 'open', abs);
  const res = lookupPath(abs, !excl && !nofollow, !creat, !creat, creat, creat, 'open', abs);
  if (res.link) {
    if (excl) throw makeFsError('EEXIST', 'open', abs);
    const nd = res.link.getNode();
    if ((flags & O_DIRECTORY) !== 0 && !nd.isDirectory()) throw makeFsError('ENOTDIR', 'open', abs);
    if (nd.isSymlink()) throw makeFsError('ELOOP', 'open', abs);
    if (nd.isDirectory()) {
      if (creat || (flags & 3) !== 0 || (flags & O_TRUNC) !== 0)
        throw makeFsError('EISDIR', 'open', abs);
    } else if (!nd.isFile()) {
      throw makeFsError('EINVAL', 'open', abs);
    }
    const am = flags & 3;
    const needRead = am === O_RDONLY || am === O_RDWR;
    const needWrite = am === O_WRONLY || am === O_RDWR || (flags & O_TRUNC) !== 0;
    if (needRead && !nd.canRead()) throw makeFsError('EACCES', 'open', abs);
    if (needWrite && !nd.canWrite()) throw makeFsError('EACCES', 'open', abs);
    return { kind: 'existing', link: res.link, node: nd };
  }
  if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'open', abs);
  ensureCreatePathFits(res.parent, res.name, 'open', abs);
  return { kind: 'create', parent: res.parent, name: res.name, mode: mode & 0o7777 };
}

function parseTimeMs(value: unknown, fallbackMs: number, syscall: string): number {
  if (value === null) {
    if (!Number.isFinite(fallbackMs) || Math.abs(fallbackMs) > 8.64e15) return Date.now();
    return Math.trunc(fallbackMs);
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw makeFsError('EINVAL', syscall);
  // 8.64e12 seconds is ECMAScript's Date ceiling; beyond that getTime() would be NaN.
  if (Math.abs(value) > 8.64e12)
    throw Object.assign(new RangeError('Time value is out of range for Date'), {
      code: 'ERR_OUT_OF_RANGE',
    });
  const prod = value * 1000;
  const rounded = Math.round(prod);
  const ms = Math.abs(prod - rounded) < 1e-6 ? rounded : Math.trunc(prod);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15)
    throw Object.assign(new RangeError('Time value is out of range for Date'), {
      code: 'ERR_OUT_OF_RANGE',
    });
  return ms;
}

/**
 * Sets access and modification times in seconds. A null time is libuv's
 * UV_FS_UTIME_OMIT (Node passes NaN for an invalid Date): that time is kept.
 * Negative pre-epoch times from Date or string coercion are preserved verbatim.
 */
function setTimes(owner: ProcState | undefined, op: string, args: unknown[]): void {
  const syscall = op === 'futimesSync' ? 'futime' : op === 'lutimesSync' ? 'lutime' : 'utime';
  const okTime = (v: unknown) => v === null || (typeof v === 'number' && Number.isFinite(v));
  if (args.length < 3 || !okTime(args[1]) || !okTime(args[2])) throw makeFsError('EINVAL', syscall);
  let node: KNode;
  if (op === 'futimesSync') {
    const { desc } = resolveFd(owner, args[0], syscall);
    if (desc.kind !== 'file') {
      const ams = parseTimeMs(args[1], desc.atimeMs, syscall);
      const mms = parseTimeMs(args[2], desc.mtimeMs, syscall);
      desc.atimeMs = ams;
      desc.mtimeMs = mms;
      desc.ctimeMs = Date.now();
      return;
    }
    node = volume.fds[desc.memfsFd]!.node;
  } else {
    const abs = normalizePathArg(args[0], syscall);
    const res = lookupPath(abs, op === 'utimesSync', true, true, false, false, syscall, abs);
    node = res.link!.getNode();
  }
  const ams = parseTimeMs(args[1], node._atime.getTime(), syscall);
  const mms = parseTimeMs(args[2], node._mtime.getTime(), syscall);
  node._atime = new Date(ams);
  node._mtime = new Date(mms);
  node._ctime = new Date();
  bumpFsEpoch();
  const acc = nodeAccountings.get(node);
  if (acc) fireChangeForNode(acc);
}

function checkRecursiveRemovePerms(top: KLink, syscall: string, errPath: string): void {
  const stack: KLink[] = [top];
  const seen = new Set<KLink>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) throw fault('EIO', 'Filesystem graph contains a cycle');
    seen.add(cur);
    const nd = cur.getNode();
    if (!nd.isDirectory()) continue;
    if (!nd.canRead()) throw makeFsError('EACCES', syscall, errPath);
    let any = false;
    for (const [nm, ch] of cur.children) {
      if (ch && nm !== '.' && nm !== '..') {
        any = true;
        if (ch.getNode().isDirectory()) stack.push(ch);
      }
    }
    if (any && (!nd.canWrite() || !nd.canExecute())) throw makeFsError('EACCES', syscall, errPath);
  }
}

function ensureRenameFits(src: KLink, newParent: KLink, newName: string, errPath: string): void {
  const npAbs = linkAbsPath(newParent);
  const baseBytes =
    (npAbs === '/' ? 1 : Buffer.byteLength(npAbs, 'utf8') + 1) + Buffer.byteLength(newName, 'utf8');
  const baseDepth = linkDepth(newParent) + 1;
  const stack: Array<{ l: KLink; depth: number; bytes: number }> = [
    { l: src, depth: baseDepth, bytes: baseBytes },
  ];
  const seen = new Set<KLink>();
  while (stack.length > 0) {
    const f = stack.pop()!;
    if (f.depth > MAX_PATH_DEPTH || f.bytes > MAX_PATH_BYTES)
      throw makeFsError('ENAMETOOLONG', 'rename', errPath);
    if (seen.has(f.l)) throw fault('EIO', 'Filesystem graph contains a cycle');
    seen.add(f.l);
    for (const [nm, ch] of f.l.children) {
      if (ch && nm !== '.' && nm !== '..')
        stack.push({
          l: ch,
          depth: f.depth + 1,
          bytes: f.bytes + 1 + Buffer.byteLength(nm, 'utf8'),
        });
    }
  }
}

type VDir =
  | { kind: 'real'; link: KLink }
  | {
      kind: 'new';
      parent: VDir;
      name: string;
      children: Map<string, VDir>;
      absLen: number;
      depth: number;
    };

function mkdirRecursive(abs: string, mode: number): string | undefined {
  const root = volume.root;
  const realCache = new Map<KLink, VDir>();
  const realVdir = (link: KLink): VDir => {
    let v = realCache.get(link);
    if (!v) {
      v = { kind: 'real', link };
      realCache.set(link, v);
    }
    return v;
  };
  const realOverlay = new Map<KLink, Map<string, VDir>>();
  let links = 0;
  let ops = 0;
  const tick = () => {
    if (++ops > 200000) throw makeFsError('ELOOP', 'mkdir', abs);
  };

  type StepRes =
    | { kind: 'dir'; vdir: VDir; trailing: boolean }
    | { kind: 'nondir'; trailing: boolean };

  const resolveSym = (base: VDir, target: string): StepRes => {
    if (typeof target !== 'string' || target.length === 0 || target.includes('\0'))
      throw makeFsError('ENOENT', 'mkdir', abs);
    tick();
    const trailing = target.endsWith('/');
    const segs = target.split('/').filter(Boolean);
    let cur: VDir = target.startsWith('/') ? realVdir(root) : base;
    if (segs.length === 0) return { kind: 'dir', vdir: cur, trailing: true };
    for (let i = 0; i < segs.length; i++) {
      tick();
      const sg = segs[i]!;
      const last = i === segs.length - 1;
      const cx = cur.kind === 'real' ? cur.link.getNode().canExecute() : (mode & 0o100) !== 0;
      if (!cx) throw makeFsError('EACCES', 'mkdir', abs);
      if (sg === '.') {
        if (last) return { kind: 'dir', vdir: cur, trailing: true };
        continue;
      }
      if (sg === '..') {
        if (cur.kind === 'new') cur = cur.parent;
        else if (cur.link !== root && cur.link.parent) cur = realVdir(cur.link.parent);
        if (last) return { kind: 'dir', vdir: cur, trailing: true };
        continue;
      }
      const nv = cur.kind === 'new' ? cur.children.get(sg) : realOverlay.get(cur.link)?.get(sg);
      if (nv) {
        cur = nv;
        if (last) return { kind: 'dir', vdir: cur, trailing };
        continue;
      }
      // Dangling through uncreated portions: recursive mkdir does not auto-create
      // missing symlink targets, matching Node's EEXIST-then-stat(ENOENT) fallback.
      if (cur.kind === 'new') throw makeFsError('ENOENT', 'mkdir', abs);
      const ch = cur.link.children.get(sg);
      if (!ch) throw makeFsError('ENOENT', 'mkdir', abs);
      const nd = ch.getNode();
      if (nd.isSymlink()) {
        if (++links > MAX_SYMLINK_HOPS) throw makeFsError('ELOOP', 'mkdir', abs);
        const sub = resolveSym(cur, typeof nd.symlink === 'string' ? nd.symlink : '');
        if (sub.kind === 'nondir') {
          if (!last || trailing || sub.trailing) throw makeFsError('ENOTDIR', 'mkdir', abs);
          return { kind: 'nondir', trailing: false };
        }
        cur = sub.vdir;
        if (last) return { kind: 'dir', vdir: cur, trailing: trailing || sub.trailing };
        continue;
      }
      if (nd.isDirectory()) {
        cur = realVdir(ch);
        if (last) return { kind: 'dir', vdir: cur, trailing };
        continue;
      }
      if (!last || trailing) throw makeFsError('ENOTDIR', 'mkdir', abs);
      return { kind: 'nondir', trailing: false };
    }
    return { kind: 'dir', vdir: cur, trailing };
  };

  let curr: VDir = realVdir(root);
  let firstCreated: string | undefined;
  let creations = 0;
  const ordered: Extract<VDir, { kind: 'new' }>[] = [];
  let pos = 1;
  while (pos < abs.length) {
    tick();
    if (abs[pos] === '/') {
      pos++;
      continue;
    }
    let end = abs.indexOf('/', pos);
    if (end === -1) end = abs.length;
    const seg = abs.slice(pos, end);
    let tp = end;
    while (tp < abs.length && abs[tp] === '/') tp++;
    const isLast = tp === abs.length;
    const hasSlashAfter = end < abs.length;

    const canX = curr.kind === 'real' ? curr.link.getNode().canExecute() : (mode & 0o100) !== 0;
    if (!canX) throw makeFsError('EACCES', 'mkdir', abs);

    if (seg === '.') {
      pos = tp;
      continue;
    }
    if (seg === '..') {
      if (curr.kind === 'new') curr = curr.parent;
      else if (curr.link !== root && curr.link.parent) curr = realVdir(curr.link.parent);
      pos = tp;
      continue;
    }
    const nv = curr.kind === 'new' ? curr.children.get(seg) : realOverlay.get(curr.link)?.get(seg);
    if (nv) {
      curr = nv;
      pos = tp;
      continue;
    }
    if (curr.kind === 'real') {
      const child = curr.link.children.get(seg);
      if (child) {
        const cnd = child.getNode();
        if (cnd.isSymlink()) {
          if (++links > MAX_SYMLINK_HOPS) throw makeFsError('ELOOP', 'mkdir', abs);
          const sub = resolveSym(curr, typeof cnd.symlink === 'string' ? cnd.symlink : '');
          if (sub.kind === 'nondir')
            throw makeFsError(!isLast || hasSlashAfter ? 'ENOTDIR' : 'EEXIST', 'mkdir', abs);
          curr = sub.vdir;
          pos = tp;
          continue;
        }
        if (!cnd.isDirectory())
          throw makeFsError(!isLast || hasSlashAfter ? 'ENOTDIR' : 'EEXIST', 'mkdir', abs);
        curr = realVdir(child);
        pos = tp;
        continue;
      }
    }
    const canW = curr.kind === 'real' ? curr.link.getNode().canWrite() : (mode & 0o200) !== 0;
    if (!canW) throw makeFsError('EACCES', 'mkdir', abs);
    const isRootCurr = curr.kind === 'real' && curr.link === root;
    const pDepth = curr.kind === 'real' ? linkDepth(curr.link) : curr.depth;
    const pLen =
      curr.kind === 'real'
        ? isRootCurr
          ? 1
          : Buffer.byteLength(linkAbsPath(curr.link), 'utf8')
        : curr.absLen;
    const segBytes = Buffer.byteLength(seg, 'utf8');
    const nDepth = pDepth + 1;
    const nLen = isRootCurr ? 1 + segBytes : pLen + 1 + segBytes;
    if (nDepth > MAX_PATH_DEPTH || nLen > MAX_PATH_BYTES)
      throw makeFsError('ENAMETOOLONG', 'mkdir', abs);
    creations++;
    ensureInodeQuota(volume, creations);
    const nd: Extract<VDir, { kind: 'new' }> = {
      kind: 'new',
      parent: curr,
      name: seg,
      children: new Map(),
      absLen: nLen,
      depth: nDepth,
    };
    if (curr.kind === 'new') {
      curr.children.set(seg, nd);
    } else {
      let overlay = realOverlay.get(curr.link);
      if (!overlay) {
        overlay = new Map();
        realOverlay.set(curr.link, overlay);
      }
      overlay.set(seg, nd);
    }
    ordered.push(nd);
    if (firstCreated === undefined) firstCreated = abs.slice(0, end);
    curr = nd;
    pos = tp;
  }

  const newToLink = new Map<VDir, KLink>();
  for (const nd of ordered) {
    const plink = nd.parent.kind === 'real' ? nd.parent.link : newToLink.get(nd.parent)!;
    newToLink.set(nd, addChildLink(plink, nd.name, volume.createNode(S_IFDIR | mode)));
  }
  return firstCreated;
}

function attachPaths(error: unknown, syscall: string, src: unknown, dst: unknown): void {
  if (
    !record(error) ||
    typeof error.code !== 'string' ||
    error.code.startsWith('ERR_') ||
    errorTaxonomy(error).kind !== undefined
  )
    return;
  error.syscall = syscall;
  const safe = (v: unknown) =>
    typeof v === 'string' && !v.includes('\0') && v.length <= MAX_SYMLINK_BYTES ? v : undefined;
  const sp = safe(src);
  const dp = safe(dst);
  if (sp !== undefined) error.path = sp;
  if (dp !== undefined) error.dest = dp;
}

function copyFile(args: unknown[]): void {
  try {
    const src = normalizePathArg(args[0], 'copyfile');
    const dst = normalizePathArg(args[1], 'copyfile');
    const mode = copyFileMode(args[2]);
    if (mode & COPYFILE_FICLONE_FORCE)
      throw fault('ENOSYS', 'Forced copy-on-write cloning is not implemented');
    const sr = lookupPath(src, true, true, true, false, false, 'copyfile', src);
    const snd = sr.link!.getNode();
    if (snd.isDirectory()) throw makeFsError('EISDIR', 'copyfile', src);
    if (!snd.isFile()) throw makeFsError('EINVAL', 'copyfile', src);
    if (!snd.canRead()) throw makeFsError('EACCES', 'copyfile', src);
    const excl = (mode & COPYFILE_EXCL) !== 0;
    const dr = lookupPath(dst, !excl, false, false, true, true, 'copyfile', dst);
    const sacc = requireAcc(snd);
    if (dr.link) {
      if (excl) throw makeFsError('EEXIST', 'copyfile', dst);
      const dnd = dr.link.getNode();
      if (dnd.isDirectory()) throw makeFsError('EISDIR', 'copyfile', dst);
      if (!dnd.isFile()) throw makeFsError('EINVAL', 'copyfile', dst);
      if (dnd === snd) return;
      if (!dnd.canWrite()) throw makeFsError('EACCES', 'copyfile', dst);
      ensureDescriptorQuota(volume);
      const dacc = requireAcc(dnd);
      checkNodeGrow(dacc, sacc.bytes);
      // Direct in-memory copy into target backing avoids unbounded transient
      // buffers when copying large append-grown files.
      const prevBytes = dacc.bytes;
      const backing = reserveFile(dacc, sacc.bytes);
      if (sacc.bytes > 0) backing.set(sacc.buf.subarray(0, sacc.bytes), 0);
      commitNodeBytes(dacc, sacc.bytes);
      if (dacc.bytes < prevBytes && dacc.bytes < dacc.buf.byteLength) {
        maybeCompact(dacc);
        if (dacc.bytes < dacc.buf.byteLength)
          dacc.buf.fill(0, dacc.bytes, Math.min(prevBytes, dacc.buf.byteLength));
      }
      dnd.mode = S_IFREG | (snd.mode & 0o7777);
      snd._atime = new Date();
      touchNode(dacc);
    } else {
      if (!dr.parent.getNode().canWrite()) throw makeFsError('EACCES', 'copyfile', dst);
      ensureCreatePathFits(dr.parent, dr.name, 'copyfile', dst);
      ensureDescriptorQuota(volume);
      ensureInodeQuota(volume, 1);
      ensureByteQuota(volume, sacc.bytes);
      const nb = sacc.bytes > 0 ? sacc.buf.slice(0, sacc.bytes) : EMPTY_BYTES;
      const dnd = volume.createNode(S_IFREG | (snd.mode & 0o7777));
      const dacc = requireAcc(dnd);
      dacc.buf = nb;
      dacc.bytes = nb.byteLength;
      snd._atime = new Date();
      addChildLink(dr.parent, dr.name, dnd);
      if (dacc.bytes > 0) fireChangeForNode(dacc);
    }
  } catch (error) {
    attachPaths(error, 'copyfile', args[0], args[1]);
    throw error;
  }
}

function getOpenFileForFd(owner: ProcState | undefined, raw: number, syscall: string): KFile {
  const { desc } = resolveFd(owner, raw, syscall);
  if (desc.kind === 'file') return volume.fds[desc.memfsFd]!;
  if (syscall === 'read' && desc.kind === 'output') throw makeFsError('EBADF', syscall);
  if (syscall === 'write' && desc.kind === 'stdin') throw makeFsError('EBADF', syscall);
  throw makeFsError('EINVAL', syscall);
}

function filesystem(pid: number, op: string, args: unknown[]): unknown {
  if (!allowed.has(op)) throw fault('ENOSYS', `Unsupported fs operation: ${op}`);
  if (op === 'lseekSync') return lseekDescriptor(pid, args);
  const owner = processes.get(pid);
  if (pid !== 0 && !owner) throw fault('ESRCH', 'Process exited');
  if (op === 'utimesSync' || op === 'lutimesSync' || op === 'futimesSync') {
    setTimes(owner, op, args);
    return;
  }
  if (op === 'constants') {
    if (args.length !== 0) throw fault('EINVAL', 'Filesystem constants takes no arguments');
    return { ...FS_CONSTANTS, SEEK_SET, SEEK_CUR, SEEK_END };
  }
  if (op === 'accessSync') {
    const abs = normalizePathArg(args[0], 'access');
    const mode = args[1] === undefined ? 0 : args[1];
    if (typeof mode !== 'number' || !Number.isInteger(mode) || mode < 0 || mode > 7)
      throw makeFsError('EINVAL', 'access', abs);
    const nd = lookupPath(abs, true, true, true, false, false, 'access', abs).link!.getNode();
    if (
      (mode & 4 && !nd.canRead()) ||
      (mode & 2 && !nd.canWrite()) ||
      (mode & 1 && !nd.canExecute())
    )
      throw makeFsError('EACCES', 'access', abs);
    return;
  }
  if (op === 'existsSync') {
    if (args[0] === '' || (args[0] instanceof Uint8Array && args[0].byteLength === 0)) return false;
    try {
      const abs = normalizePathArg(args[0], 'stat');
      return typeof tryLookupPath(abs, true, true, true, false, false) !== 'string';
    } catch {
      // Missing, ELOOP and bad/NUL/empty paths are all false for existsSync.
      return false;
    }
  }
  if (op === 'statSync' || op === 'lstatSync') {
    const syscall = op === 'statSync' ? 'stat' : 'lstat';
    const bigint = record(args[1]) && args[1].bigint === true;
    const noEntry = record(args[1]) && args[1].throwIfNoEntry === false;
    if (noEntry && (args[0] === '' || (args[0] instanceof Uint8Array && args[0].byteLength === 0)))
      return undefined;
    let abs: string;
    try {
      abs = normalizePathArg(args[0], syscall);
    } catch (error) {
      const code = record(error) ? error.code : undefined;
      if (noEntry && (code === 'ENOENT' || (code === 'ENOTDIR' && op === 'statSync')))
        return undefined;
      throw error;
    }
    const res = tryLookupPath(abs, op === 'statSync', true, true, false, false);
    if (typeof res === 'string') {
      if (noEntry && (res === 'ENOENT' || (res === 'ENOTDIR' && op === 'statSync')))
        return undefined;
      throw makeFsError(res, syscall, abs);
    }
    return buildStat(res.link!.getNode(), bigint);
  }
  if (op === 'statfsSync') {
    const bigint = record(args[1]) && args[1].bigint === true;
    const abs = normalizePathArg(args[0], 'statfs');
    lookupPath(abs, true, true, true, false, false, 'statfs', abs);
    const usage = getVolumeUsage(volume);
    const fsLimits = resourceLimits().filesystem;
    const bsize = 4096;
    const blocks = Math.floor(fsLimits.maxTotalBytes / bsize);
    const usedBlocks = Math.min(blocks, Math.ceil(Math.max(0, usage.bytes) / bsize));
    const bfree = Math.max(0, blocks - usedBlocks);
    const files = fsLimits.maxInodes;
    const ffree = Math.max(0, files - Math.max(0, usage.inodes));
    // TMPFS_MAGIC; capacity and availability reflect live volume quotas.
    const type = 0x01021994;
    if (bigint) {
      return {
        type: BigInt(type),
        bsize: BigInt(bsize),
        frsize: BigInt(bsize),
        blocks: BigInt(blocks),
        bfree: BigInt(bfree),
        bavail: BigInt(bfree),
        files: BigInt(files),
        ffree: BigInt(ffree),
      };
    }
    return { type, bsize, frsize: bsize, blocks, bfree, bavail: bfree, files, ffree };
  }
  if (op === 'fstatSync') {
    const { desc } = resolveFd(owner, args[0], 'fstat');
    const bigint = record(args[1]) && args[1].bigint === true;
    if (desc.kind !== 'file') return fstatNonFile(desc, bigint);
    return buildStat(volume.fds[desc.memfsFd]!.node, bigint);
  }
  if (op === 'readlinkSync') {
    const abs = normalizePathArg(args[0], 'readlink');
    const encoding = parseStringEncodingOpt(args[1]);
    const nd = lookupPath(abs, false, true, true, false, false, 'readlink', abs).link!.getNode();
    if (!nd.isSymlink() || typeof nd.symlink !== 'string')
      throw makeFsError('EINVAL', 'readlink', abs);
    return encodeStr(nd.symlink, encoding);
  }
  if (op === 'realpathSync') {
    const abs = normalizePathArg(args[0], 'lstat');
    const encoding = parseStringEncodingOpt(args[1]);
    const lnk = lookupPath(abs, true, true, true, false, false, 'lstat', abs).link!;
    return encodeStr(linkAbsPath(lnk), encoding);
  }
  if (op === 'copyFileSync') {
    copyFile(args);
    return;
  }
  if (op === 'symlinkSync') {
    try {
      const target = normalizePathArg(args[0], 'symlink', true);
      const abs = normalizePathArg(args[1], 'symlink');
      if (
        args[2] !== undefined &&
        args[2] !== null &&
        args[2] !== 'file' &&
        args[2] !== 'dir' &&
        args[2] !== 'junction'
      )
        throw Object.assign(new TypeError("The argument 'type' is invalid for symlink"), {
          code: 'ERR_INVALID_ARG_VALUE',
        });
      const res = lookupPath(abs, false, false, false, true, false, 'symlink', abs);
      if (res.link) throw makeFsError('EEXIST', 'symlink', abs);
      if (res.trailingSlash) throw makeFsError('ENOENT', 'symlink', abs);
      if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'symlink', abs);
      ensureCreatePathFits(res.parent, res.name, 'symlink', abs);
      const tBytes = Buffer.byteLength(target, 'utf8');
      ensureInodeQuota(volume, 1);
      ensureByteQuota(volume, tBytes);
      const nd = volume.createNode(S_IFLNK | 0o777);
      nd.symlink = target;
      requireAcc(nd).bytes = tBytes;
      addChildLink(res.parent, res.name, nd);
      return;
    } catch (error) {
      attachPaths(error, 'symlink', args[0], args[1]);
      throw error;
    }
  }
  if (op === 'linkSync') {
    try {
      const src = normalizePathArg(args[0], 'link');
      const dst = normalizePathArg(args[1], 'link');
      // Linux link(2) does not follow a final symlink on the source unless a trailing slash forces it.
      const snode = lookupPath(src, false, true, true, false, false, 'link', src).link!.getNode();
      if (snode.isDirectory()) throw makeFsError('EPERM', 'link', src);
      const dr = lookupPath(dst, false, false, false, true, false, 'link', dst);
      if (dr.link) throw makeFsError('EEXIST', 'link', dst);
      if (dr.trailingSlash) throw makeFsError('ENOENT', 'link', dst);
      if (!dr.parent.getNode().canWrite()) throw makeFsError('EACCES', 'link', dst);
      ensureCreatePathFits(dr.parent, dr.name, 'link', dst);
      if (requireAcc(snode).links >= MAX_HARD_LINKS) throw makeFsError('EMLINK', 'link', src);
      ensureInodeQuota(volume, 0, 1);
      snode._ctime = new Date();
      addChildLink(dr.parent, dr.name, snode);
      return;
    } catch (error) {
      attachPaths(error, 'link', args[0], args[1]);
      throw error;
    }
  }
  if (op === 'unlinkSync') {
    const abs = normalizePathArg(args[0], 'unlink');
    const res = lookupPath(abs, false, false, false, false, false, 'unlink', abs);
    const lnk = res.link!;
    if (lnk.getNode().isDirectory()) throw makeFsError('EISDIR', 'unlink', abs);
    if (res.trailingSlash) throw makeFsError('ENOTDIR', 'unlink', abs);
    if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'unlink', abs);
    unlinkOne(res.parent, lnk, true);
    return;
  }
  if (op === 'rmdirSync') {
    const abs = normalizePathArg(args[0], 'rmdir');
    let recursive = false;
    if (record(args[1])) {
      if (args[1].recursive !== undefined) {
        if (typeof args[1].recursive !== 'boolean')
          throw invalidArgType('The "options.recursive" property must be of type boolean');
        recursive = args[1].recursive;
      }
    } else if (args[1] !== undefined && args[1] !== null) {
      throw invalidArgType('The "options" argument must be an object');
    }
    const res = lookupPath(
      abs,
      false,
      false,
      false,
      false,
      false,
      recursive ? 'lstat' : 'rmdir',
      abs,
    );
    const lnk = res.link!;
    if (!lnk.getNode().isDirectory())
      throw makeFsError('ENOTDIR', recursive && res.trailingSlash ? 'lstat' : 'rmdir', abs);
    if (res.isDot === '.') throw makeFsError('EINVAL', 'rmdir', abs);
    if (res.isDot === '..') throw makeFsError('ENOTEMPTY', 'rmdir', abs);
    if (res.isDot === '/' || lnk === volume.root) throw makeFsError('EBUSY', 'rmdir', abs);
    if (!recursive && hasRealChildren(lnk)) throw makeFsError('ENOTEMPTY', 'rmdir', abs);
    if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'rmdir', abs);
    if (recursive) {
      checkRecursiveRemovePerms(lnk, 'rmdir', abs);
      removeTree(res.parent, lnk);
    } else {
      unlinkOne(res.parent, lnk, true);
    }
    return;
  }
  if (op === 'rmSync') {
    let force = false;
    let recursive = false;
    if (args[1] !== undefined && args[1] !== null) {
      if (!record(args[1])) throw invalidArgType('The "options" argument must be an object');
      if (args[1].force !== undefined) {
        if (typeof args[1].force !== 'boolean')
          throw invalidArgType('The "options.force" property must be of type boolean');
        force = args[1].force;
      }
      if (args[1].recursive !== undefined) {
        if (typeof args[1].recursive !== 'boolean')
          throw invalidArgType('The "options.recursive" property must be of type boolean');
        recursive = args[1].recursive;
      }
    }
    let abs: string;
    let res: PathResult;
    try {
      abs = normalizePathArg(args[0], 'lstat');
      if (abs !== '/' && abs.endsWith('/'))
        lookupPath(abs, false, true, true, false, false, 'lstat', abs);
      res = lookupPath(abs, false, false, false, false, false, 'lstat', abs);
    } catch (error) {
      if (force && record(error) && error.code === 'ENOENT') return;
      throw error;
    }
    const lnk = res.link!;
    const rmEisdir = (): Error =>
      Object.assign(
        fault('ERR_FS_EISDIR', `Path is a directory: rm returned EISDIR (is a directory) ${abs}`),
        { syscall: 'rm', path: abs },
      );
    if (lnk.getNode().isDirectory()) {
      if (!recursive) throw rmEisdir();
      if (res.isDot === '.' || res.isDot === '..') throw makeFsError('EINVAL', 'rm', abs);
      if (res.isDot === '/' || lnk === volume.root) throw makeFsError('EBUSY', 'rm', abs);
      if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'rm', abs);
      checkRecursiveRemovePerms(lnk, 'rm', abs);
      removeTree(res.parent, lnk);
      return;
    }
    if (res.trailingSlash) {
      // Final slash on a symlink-to-directory: refuse rather than recursing into target contents.
      if (!recursive) throw rmEisdir();
      throw makeFsError('ENOTDIR', 'rm', abs);
    }
    if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'rm', abs);
    unlinkOne(res.parent, lnk, true);
    return;
  }
  if (op === 'renameSync') {
    try {
      const src = normalizePathArg(args[0], 'rename');
      const dst = normalizePathArg(args[1], 'rename');
      const sr = lookupPath(src, false, false, false, false, false, 'rename', src);
      const slink = sr.link!;
      const snd = slink.getNode();
      if (sr.trailingSlash && !snd.isDirectory()) throw makeFsError('ENOTDIR', 'rename', src);
      if (sr.isDot !== '' || slink === volume.root) throw makeFsError('EBUSY', 'rename', src);
      const dr = lookupPath(dst, false, false, false, true, false, 'rename', dst);
      if (dr.isDot !== '' || dr.link === volume.root) throw makeFsError('EBUSY', 'rename', dst);
      if (dr.link === slink || (dr.link && !snd.isDirectory() && dr.link.getNode() === snd)) {
        if (dr.trailingSlash && !snd.isDirectory()) throw makeFsError('ENOTDIR', 'rename', dst);
        return;
      }
      if (snd.isDirectory()) {
        let cur: KLink | null = dr.parent;
        let guard = 0;
        while (cur && guard++ <= MAX_PATH_DEPTH + 4) {
          if (cur === slink) throw makeFsError('EINVAL', 'rename', src);
          cur = cur.parent;
        }
        if (dr.link && !dr.link.getNode().isDirectory())
          throw makeFsError('ENOTDIR', 'rename', dst);
        if (dr.link && hasRealChildren(dr.link)) throw makeFsError('ENOTEMPTY', 'rename', dst);
      } else {
        if (dr.link && dr.link.getNode().isDirectory()) throw makeFsError('EISDIR', 'rename', dst);
        if (dr.trailingSlash) throw makeFsError('ENOTDIR', 'rename', dst);
      }
      if (!sr.parent.getNode().canWrite() || !dr.parent.getNode().canWrite())
        throw makeFsError('EACCES', 'rename', src);
      if (snd.isDirectory() && sr.parent !== dr.parent && !snd.canWrite())
        throw makeFsError('EACCES', 'rename', src);
      ensureRenameFits(slink, dr.parent, dr.name, src);
      if (dr.link) {
        unlinkOne(dr.parent, dr.link, false);
        detachOverwrittenWatchers(dr.link);
      }
      const oldParent = sr.parent;
      const oldName = sr.name;
      renameLinkInTree(slink, oldParent, dr.parent, dr.name);
      fireRename(oldParent, oldName, slink, 'move-from');
      fireRename(dr.parent, dr.name, slink, 'move-to');
      return;
    } catch (error) {
      attachPaths(error, 'rename', args[0], args[1]);
      throw error;
    }
  }
  if (op === 'mkdirSync') {
    const abs = normalizePathArg(args[0], 'mkdir');
    let recursive = false;
    let modeArg: unknown;
    if (typeof args[1] === 'number' || typeof args[1] === 'string') {
      modeArg = args[1];
    } else if (record(args[1])) {
      if (args[1].recursive !== undefined) {
        if (typeof args[1].recursive !== 'boolean')
          throw invalidArgType('The "options.recursive" property must be of type boolean');
        recursive = args[1].recursive;
      }
      if (args[1].mode !== undefined) modeArg = args[1].mode;
    } else if (args[1] !== undefined && args[1] !== null) {
      throw invalidArgType('The "options" argument must be an object or mode');
    }
    const mode = parseKernelMode(modeArg, 0o777);
    if (recursive) return mkdirRecursive(abs, mode);
    const res = lookupPath(abs, false, false, false, true, false, 'mkdir', abs);
    if (res.link) throw makeFsError('EEXIST', 'mkdir', abs);
    if (!res.parent.getNode().canWrite()) throw makeFsError('EACCES', 'mkdir', abs);
    ensureCreatePathFits(res.parent, res.name, 'mkdir', abs);
    ensureInodeQuota(volume, 1);
    addChildLink(res.parent, res.name, volume.createNode(S_IFDIR | mode));
    return;
  }
  if (op === 'readdirSync') {
    const abs = normalizePathArg(args[0], 'scandir');
    let encoding = 'utf8';
    let recursive = false;
    let withFileTypes = false;
    if (typeof args[1] === 'string') {
      encoding = parseStringEncodingOpt(args[1]);
    } else if (record(args[1])) {
      if (args[1].encoding !== undefined && args[1].encoding !== null)
        encoding = parseStringEncodingOpt({ encoding: args[1].encoding });
      if (args[1].recursive !== undefined) {
        if (typeof args[1].recursive !== 'boolean')
          throw invalidArgType('The "options.recursive" property must be of type boolean');
        recursive = args[1].recursive;
      }
      withFileTypes = Boolean(args[1].withFileTypes);
    } else if (args[1] !== undefined && args[1] !== null) {
      throw invalidArgType('The "options" argument must be a string or object');
    }
    const baseLink = lookupPath(abs, true, true, true, false, false, 'scandir', abs).link!;
    if (!baseLink.getNode().isDirectory()) throw makeFsError('ENOTDIR', 'scandir', abs);
    if (!baseLink.getNode().canRead()) throw makeFsError('EACCES', 'scandir', abs);
    let baseAbs = abs;
    while (baseAbs.length > 1 && baseAbs.endsWith('/')) baseAbs = baseAbs.slice(0, -1);
    const list: unknown[] = [];
    const baseCap = Math.max(64 * 1024 * 1024, resourceLimits().snapshot.bytes);
    const replyCap = pid === 0 ? baseCap : Math.min(baseCap, guestMaxPayloadBytes());
    let replyBytes = 256;
    const stack: Array<{ link: KLink; parent: KLink; rel: string; nm: string }> = [];
    const pushChildren = (dir: KLink, rel: string) => {
      const names: string[] = [];
      for (const [nm, ch] of dir.children) if (ch && nm !== '.' && nm !== '..') names.push(nm);
      names.sort();
      for (let i = names.length - 1; i >= 0; i--) {
        const nm = names[i]!;
        stack.push({
          link: dir.children.get(nm)!,
          parent: dir,
          rel: rel ? rel + '/' + nm : nm,
          nm,
        });
      }
    };
    pushChildren(baseLink, '');
    while (stack.length > 0) {
      const f = stack.pop()!;
      const nd = f.link.getNode();
      if (withFileTypes) {
        const subRel = f.rel.slice(0, Math.max(0, f.rel.length - f.nm.length - 1));
        const pp =
          f.rel.length === f.nm.length
            ? baseAbs
            : baseAbs === '/'
              ? '/' + subRel
              : baseAbs + '/' + subRel;
        const encName = encodeStr(f.nm, encoding);
        replyBytes += 64 + encodedReplyBytes(encName) + Buffer.byteLength(pp, 'utf8');
        if (replyBytes > replyCap) throw fault('E2BIG', 'Directory listing exceeds limit');
        list.push({ name: encName, mode: nd.mode, parentPath: pp });
      } else {
        const encRel = encodeStr(f.rel, encoding);
        replyBytes += 8 + encodedReplyBytes(encRel);
        if (replyBytes > replyCap) throw fault('E2BIG', 'Directory listing exceeds limit');
        list.push(encRel);
      }
      if (recursive && nd.isDirectory()) {
        if (!f.parent.getNode().canExecute() || !nd.canRead())
          throw makeFsError(
            'EACCES',
            'scandir',
            baseAbs === '/' ? '/' + f.rel : baseAbs + '/' + f.rel,
          );
        pushChildren(f.link, f.rel);
      }
    }
    return list;
  }
  if (op === 'chmodSync') {
    const abs = normalizePathArg(args[0], 'chmod');
    if (args[1] === undefined) throw invalidArgType('The "mode" argument is required');
    const mode = parseKernelMode(args[1], 0);
    const nd = lookupPath(abs, true, true, true, false, false, 'chmod', abs).link!.getNode();
    // chmod is a metadata update: do not bump mtime or atime.
    nd.mode = (nd.mode & S_IFMT) | mode;
    nd._ctime = new Date();
    bumpFsEpoch();
    const acc = nodeAccountings.get(nd);
    if (acc) fireChangeForNode(acc);
    return;
  }
  if (op === 'fchmodSync') {
    const { desc } = resolveFd(owner, args[0], 'fchmod');
    if (args[1] === undefined) throw invalidArgType('The "mode" argument is required');
    const mode = parseKernelMode(args[1], 0);
    if (desc.kind !== 'file') {
      desc.ctimeMs = Date.now();
      return;
    }
    const nd = volume.fds[desc.memfsFd]!.node;
    nd.mode = (nd.mode & S_IFMT) | mode;
    nd._ctime = new Date();
    bumpFsEpoch();
    const acc = nodeAccountings.get(nd);
    if (acc) fireChangeForNode(acc);
    return;
  }
  if (op === 'openSync') {
    if (pid === 0 || !owner) throw makeFsError('EBADF', 'open');
    const abs = normalizePathArg(args[0], 'open');
    const flags = parseFlags(args[1], O_RDONLY);
    const mode = parseKernelMode(args[2] === null ? undefined : args[2], 0o666);
    const plan = planOpen(abs, flags, mode);
    ensureDescriptorQuota(volume);
    let lnk: KLink;
    let nd: KNode;
    if (plan.kind === 'create') {
      ensureInodeQuota(volume, 1);
      nd = volume.createNode(S_IFREG | plan.mode);
      lnk = addChildLink(plan.parent, plan.name, nd);
    } else {
      lnk = plan.link;
      nd = plan.node;
      if ((flags & O_TRUNC) !== 0) truncateFileNode(requireAcc(nd), 0);
    }
    const fd = allocateFd(lnk, nd, flags);
    owner.fds.set(fd, { kind: 'file', memfsFd: fd });
    return fd;
  }
  if (op === 'closeSync') {
    const { descriptor, desc } = resolveFd(owner, args[0], 'close', true);
    owner!.fds.delete(descriptor);
    owner!.fileStdio.delete(descriptor);
    if (desc.kind === 'file') closeUnownedDescriptor(desc.memfsFd);
    else if (desc.kind === 'stdin') maybeNotifyDrain(desc.pipe);
    return;
  }
  if (op === 'ftruncateSync') {
    const { desc } = resolveFd(owner, args[0], 'ftruncate');
    if (desc.kind !== 'file') throw makeFsError('EINVAL', 'ftruncate');
    const file = volume.fds[desc.memfsFd]!;
    if ((file.flags & 3) === O_RDONLY || !file.node.isFile())
      throw makeFsError('EINVAL', 'ftruncate');
    const len = args[1] === undefined ? 0 : args[1];
    if (typeof len !== 'number' || !Number.isSafeInteger(len) || len < 0)
      throw makeFsError('EINVAL', 'ftruncate');
    const acc = requireAcc(file.node);
    if (len > acc.bytes) {
      const wl = resourceLimits().filesystem.descriptorWriteBytes;
      const growth = len - acc.bytes;
      if (growth > wl)
        throw fault('E2BIG', `Truncation exceeds ${wl} byte limit`, {
          limit: wl,
          actual: growth,
        });
    }
    truncateFileNode(acc, len);
    return;
  }
  if (op === 'readSync') {
    const { desc } = resolveFd(owner, args[0], 'read');
    const buf = args[1];
    let offset = 0;
    let length: number;
    if (buf === null) {
      if ((args[2] ?? 0) !== 0) throw makeFsError('EINVAL', 'read');
      const rl = args[3];
      if (typeof rl !== 'number' || !Number.isSafeInteger(rl) || rl < 0)
        throw makeFsError('EINVAL', 'read');
      length = rl;
    } else if (buf instanceof Uint8Array) {
      const off = args[2] ?? 0;
      if (typeof off !== 'number' || !Number.isSafeInteger(off) || off < 0 || off > buf.byteLength)
        throw makeFsError('EINVAL', 'read');
      const rl = args[3] === undefined ? buf.byteLength - off : args[3];
      if (
        typeof rl !== 'number' ||
        !Number.isSafeInteger(rl) ||
        rl < 0 ||
        off + rl > buf.byteLength
      )
        throw makeFsError('EINVAL', 'read');
      offset = off;
      length = rl;
    } else {
      throw makeFsError('EINVAL', 'read');
    }
    const position = parsePosition(args[4], 'read');
    const readLimit = resourceLimits().filesystem.descriptorReadBytes;
    if (length > readLimit)
      throw fault('E2BIG', `Read exceeds ${readLimit} byte limit`, {
        limit: readLimit,
        actual: length,
      });
    const emptyReply = () => ({ bytesRead: 0, buffer: buf === null ? new Uint8Array(0) : buf });
    // Node short-circuits zero-length reads after validation, even for wronly/dir/bad handles.
    if (length === 0) return emptyReply();
    if (desc.kind === 'output') throw makeFsError('EBADF', 'read');
    if (desc.kind === 'stdin') {
      if (position !== null) throw makeFsError('ESPIPE', 'read');
      if (pipeReadableBytes(desc.pipe) > 0) {
        const chunk = drainInputPipe(desc.pipe, length);
        if (buf === null) return { bytesRead: chunk.byteLength, buffer: chunk };
        buf.set(chunk, offset);
        return { bytesRead: chunk.byteLength, buffer: buf };
      }
      if (args[5] !== 'noEof' && (consumeLeadingEof(desc.pipe) || desc.pipe.ended))
        return emptyReply();
      throw makeFsError('EAGAIN', 'read');
    }
    const file = volume.fds[desc.memfsFd]!;
    if ((file.flags & 3) === O_WRONLY) throw makeFsError('EBADF', 'read');
    if (file.node.isDirectory()) throw makeFsError('EISDIR', 'read');
    if (!file.node.isFile()) throw makeFsError('EBADF', 'read');
    const acc = requireAcc(file.node);
    const start = position ?? normalizeCursor(file.position);
    const toRead = start >= acc.bytes ? 0 : Math.min(length, acc.bytes - start);
    if (toRead > 0) file.node._atime = new Date();
    if (position === null) file.position = start + toRead;
    if (buf === null)
      return {
        bytesRead: toRead,
        buffer: toRead === 0 ? new Uint8Array(0) : acc.buf.slice(start, start + toRead),
      };
    if (toRead > 0) buf.set(acc.buf.subarray(start, start + toRead), offset);
    return { bytesRead: toRead, buffer: buf };
  }
  if (op === 'writeSync') {
    const { desc } = resolveFd(owner, args[0], 'write');
    const wl = resourceLimits().filesystem.descriptorWriteBytes;
    let bytes: Uint8Array;
    let position: number | null;
    if (typeof args[1] === 'string') {
      position = parsePosition(args[2], 'write');
      const re = args[3];
      let enc: BufferEncoding = 'utf8';
      if (re !== undefined && re !== null) {
        if (typeof re !== 'string' || !Buffer.isEncoding(re)) throw makeFsError('EINVAL', 'write');
        enc = re;
      }
      if (enc.toLowerCase() === 'hex' && args[1].length % 2 !== 0)
        throw makeFsError('EINVAL', 'write');
      const bl = Buffer.byteLength(args[1], enc);
      if (bl > wl)
        throw fault('E2BIG', `Write exceeds ${wl} byte limit`, { limit: wl, actual: bl });
      bytes = Buffer.from(args[1], enc);
    } else if (args[1] instanceof Uint8Array) {
      const off = args[2] ?? 0;
      if (
        typeof off !== 'number' ||
        !Number.isSafeInteger(off) ||
        off < 0 ||
        off > args[1].byteLength
      )
        throw makeFsError('EINVAL', 'write');
      const rl = args[3] === undefined ? args[1].byteLength - off : args[3];
      if (
        typeof rl !== 'number' ||
        !Number.isSafeInteger(rl) ||
        rl < 0 ||
        off + rl > args[1].byteLength
      )
        throw makeFsError('EINVAL', 'write');
      position = parsePosition(args[4], 'write');
      if (rl > wl)
        throw fault('E2BIG', `Write exceeds ${wl} byte limit`, { limit: wl, actual: rl });
      bytes = off === 0 && rl === args[1].byteLength ? args[1] : args[1].subarray(off, off + rl);
    } else {
      throw makeFsError('EINVAL', 'write');
    }
    if (bytes.byteLength > wl)
      throw fault('E2BIG', `Write exceeds ${wl} byte limit`, {
        limit: wl,
        actual: bytes.byteLength,
      });
    if (desc.kind === 'stdin') throw makeFsError('EBADF', 'write');
    if (desc.kind === 'output') {
      if (position !== null) throw makeFsError('ESPIPE', 'write');
      return { outputStream: desc.stream };
    }
    const file = volume.fds[desc.memfsFd]!;
    if ((file.flags & 3) === O_RDONLY) throw makeFsError('EBADF', 'write');
    if (!file.node.isFile())
      throw makeFsError(file.node.isDirectory() ? 'EISDIR' : 'EBADF', 'write');
    // POSIX: a zero-byte write on a regular file does not extend or move the cursor.
    if (bytes.byteLength === 0) return 0;
    const acc = requireAcc(file.node);
    // O_APPEND forces writes to current end, ignoring lseek/explicit position per Linux pwrite.
    // WASI fd_write/fd_pwrite pass a per-call hint so fdstat_set_flags and pwrite apply even to inherited stdio fds.
    const hint = args[1] instanceof Uint8Array ? args[5] : undefined;
    const isAppend =
      hint === 'append' ? true : hint === 'noAppend' ? false : (file.flags & O_APPEND) !== 0;
    const start = isAppend ? acc.bytes : (position ?? normalizeCursor(file.position));
    if (start > acc.bytes) {
      const gap = start - acc.bytes;
      if (gap > wl || gap + bytes.byteLength > wl) {
        const actual =
          gap > Number.MAX_SAFE_INTEGER - bytes.byteLength ? gap : gap + bytes.byteLength;
        throw fault('E2BIG', `Write exceeds ${wl} byte limit`, { limit: wl, actual });
      }
    }
    writeFileNode(acc, bytes, start);
    if (position === null) file.position = start + bytes.byteLength;
    return bytes.byteLength;
  }
  if (op === 'writeFileSync' || op === 'appendFileSync') {
    const isAppendOp = op === 'appendFileSync';
    let encoding: BufferEncoding = 'utf8';
    let flagRaw: unknown;
    let modeRaw: unknown;
    if (typeof args[2] === 'string') {
      encoding = parseEncodingForData(args[2]);
    } else if (record(args[2])) {
      if (args[2].encoding !== undefined && args[2].encoding !== null)
        encoding = parseEncodingForData(args[2].encoding);
      // Falsy flag (empty string or 0) falls back to the op default per `|| 'w'`.
      if (args[2].flag) flagRaw = args[2].flag;
      if (args[2].mode !== undefined && args[2].mode !== null) modeRaw = args[2].mode;
    } else if (args[2] !== undefined && args[2] !== null) {
      throw invalidArgType('The "options" argument must be a string or object');
    }
    const wl = resourceLimits().filesystem.descriptorWriteBytes;
    let bytes: Uint8Array;
    if (args[1] instanceof Uint8Array) {
      bytes = args[1];
    } else if (typeof args[1] === 'string') {
      const bl = Buffer.byteLength(args[1], encoding);
      if (pid !== 0 && bl > wl)
        throw fault('E2BIG', `Write exceeds ${wl} byte limit`, { limit: wl, actual: bl });
      bytes = encoding === 'utf8' ? utf8Encoder.encode(args[1]) : Buffer.from(args[1], encoding);
    } else {
      throw invalidArgType('The "data" argument must be of type string or Uint8Array');
    }
    if (pid !== 0 && bytes.byteLength > wl)
      throw fault('E2BIG', `Write exceeds ${wl} byte limit`, {
        limit: wl,
        actual: bytes.byteLength,
      });
    if (typeof args[0] === 'number') {
      if (bytes.byteLength === 0) {
        if (!Number.isSafeInteger(args[0]) || args[0] < -2147483648 || args[0] > 2147483647)
          throw makeFsError('EBADF', 'write');
        return;
      }
      const file = getOpenFileForFd(owner, args[0], 'write');
      if ((file.flags & 3) === O_RDONLY) throw makeFsError('EBADF', 'write');
      if (!file.node.isFile())
        throw makeFsError(file.node.isDirectory() ? 'EISDIR' : 'EBADF', 'write');
      const acc = requireAcc(file.node);
      const pos = (file.flags & O_APPEND) !== 0 ? acc.bytes : normalizeCursor(file.position);
      if (pos > acc.bytes) {
        const gap = pos - acc.bytes;
        if (gap > wl || gap + bytes.byteLength > wl) {
          const actual =
            gap > Number.MAX_SAFE_INTEGER - bytes.byteLength ? gap : gap + bytes.byteLength;
          throw fault('E2BIG', `Write exceeds ${wl} byte limit`, { limit: wl, actual });
        }
      }
      writeFileNode(acc, bytes, pos);
      file.position = pos + bytes.byteLength;
      return;
    }
    const abs = normalizePathArg(args[0], 'open');
    const flags = parseFlags(
      flagRaw,
      isAppendOp ? O_WRONLY | O_APPEND | O_CREAT : O_WRONLY | O_CREAT | O_TRUNC,
    );
    const mode = parseKernelMode(modeRaw, 0o666);
    const plan = planOpen(abs, flags, mode);
    ensureDescriptorQuota(volume);
    if (bytes.byteLength > 0 && (flags & 3) === O_RDONLY) throw makeFsError('EBADF', 'write');
    if (plan.kind === 'existing') {
      if (!plan.node.isFile()) {
        if (bytes.byteLength === 0 && (flags & O_TRUNC) === 0) return;
        throw makeFsError('EISDIR', 'write');
      }
      const acc = requireAcc(plan.node);
      const trunc = (flags & O_TRUNC) !== 0;
      const app = (flags & O_APPEND) !== 0 && !trunc;
      const next = app
        ? acc.bytes + bytes.byteLength
        : trunc
          ? bytes.byteLength
          : Math.max(acc.bytes, bytes.byteLength);
      // Quota runs before truncation so an oversize `w` does not leave an empty partial file.
      checkNodeGrow(acc, next);
      if (bytes.byteLength === 0 && !trunc) return;
      const prevBytes = acc.bytes;
      const pos = app ? prevBytes : 0;
      const backing = reserveFile(acc, next);
      if (bytes.byteLength > 0) backing.set(bytes, pos);
      commitNodeBytes(acc, next);
      if (acc.bytes < prevBytes && acc.bytes < acc.buf.byteLength) {
        maybeCompact(acc);
        if (acc.bytes < acc.buf.byteLength)
          acc.buf.fill(0, acc.bytes, Math.min(prevBytes, acc.buf.byteLength));
      }
      touchNode(acc);
    } else {
      ensureInodeQuota(volume, 1);
      ensureByteQuota(volume, bytes.byteLength);
      if (bytes.byteLength > MAX_FILE_BYTES)
        throw fault('ENOSPC', 'File too large', { kind: 'limit' });
      const nb = bytes.byteLength > 0 ? new Uint8Array(bytes) : EMPTY_BYTES;
      const nd = volume.createNode(S_IFREG | plan.mode);
      const acc = requireAcc(nd);
      acc.buf = nb;
      acc.bytes = nb.byteLength;
      addChildLink(plan.parent, plan.name, nd);
      if (nb.byteLength > 0) fireChangeForNode(acc);
    }
    return;
  }
  if (op === 'readFileSync') {
    let encoding: BufferEncoding | null = null;
    let flagRaw: unknown;
    if (typeof args[1] === 'string') {
      encoding = parseEncodingForData(args[1]);
    } else if (record(args[1])) {
      if (args[1].encoding !== undefined && args[1].encoding !== null)
        encoding = parseEncodingForData(args[1].encoding);
      if (args[1].flag !== undefined) flagRaw = args[1].flag;
    } else if (args[1] !== undefined && args[1] !== null) {
      throw invalidArgType('The "options" argument must be a string or object');
    }
    let limit = resourceLimits().filesystem.fileReadBytes;
    if (pid === 0 && typeof args[2] === 'number' && Number.isSafeInteger(args[2]) && args[2] > 0)
      limit = Math.max(limit, Math.min(args[2], 256 * 1024 * 1024));
    const outCap =
      encoding === null ? 0 : pid === 0 ? 256 * 1024 * 1024 : guestMaxPayloadBytes() - 256;
    const checkSize = (actual: number) => {
      if (actual > limit)
        throw fault('E2BIG', `File exceeds ${limit} byte read limit`, { limit, actual });
      if (encoding !== null) {
        const lower = encoding.toLowerCase();
        let minOut = actual;
        if (lower === 'hex') minOut = actual * 2;
        else if (lower === 'base64' || lower === 'base64url') minOut = Math.floor((actual * 4) / 3);
        else if (
          lower === 'ucs2' ||
          lower === 'ucs-2' ||
          lower === 'utf16le' ||
          lower === 'utf-16le'
        )
          minOut = Math.floor(actual / 2);
        if (minOut > outCap)
          throw fault('E2BIG', `Encoded file exceeds ${outCap} byte reply limit`, {
            limit: outCap,
            actual: minOut,
          });
      }
    };
    let raw: Uint8Array;
    if (typeof args[0] === 'number') {
      const file = getOpenFileForFd(owner, args[0], 'read');
      if ((file.flags & 3) === O_WRONLY) throw makeFsError('EBADF', 'read');
      if (file.node.isDirectory()) throw makeFsError('EISDIR', 'read');
      if (!file.node.isFile()) throw makeFsError('EBADF', 'read');
      const acc = requireAcc(file.node);
      const pos = Math.min(acc.bytes, normalizeCursor(file.position));
      const avail = acc.bytes - pos;
      checkSize(avail);
      raw = avail === 0 ? new Uint8Array(0) : acc.buf.slice(pos, acc.bytes);
      file.position = acc.bytes;
      file.node._atime = new Date();
    } else {
      const abs = normalizePathArg(args[0], 'open');
      const flags = parseFlags(flagRaw, O_RDONLY);
      const plan = planOpen(abs, flags, 0o666);
      ensureDescriptorQuota(volume);
      if (plan.kind === 'existing' && plan.node.isDirectory()) throw makeFsError('EISDIR', 'read');
      if (plan.kind === 'create') {
        ensureInodeQuota(volume, 1);
        addChildLink(plan.parent, plan.name, volume.createNode(S_IFREG | plan.mode));
        if ((flags & 3) === O_WRONLY) throw makeFsError('EBADF', 'read');
        raw = new Uint8Array(0);
      } else {
        const acc = requireAcc(plan.node);
        if ((flags & O_TRUNC) !== 0) truncateFileNode(acc, 0);
        if ((flags & 3) === O_WRONLY) throw makeFsError('EBADF', 'read');
        checkSize(acc.bytes);
        raw = acc.bytes === 0 ? new Uint8Array(0) : acc.buf.slice(0, acc.bytes);
        plan.node._atime = new Date();
      }
    }
    if (encoding === null) return raw;
    const out = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString(encoding);
    if (pid !== 0) {
      const actual = encodedReplyBytes(out);
      if (actual > outCap)
        throw fault('E2BIG', `Encoded file exceeds ${outCap} byte reply limit`, {
          limit: outCap,
          actual,
        });
    }
    return out;
  }
  throw fault('ENOSYS', `Unsupported fs operation: ${op}`);
}

function closeUnownedDescriptor(actual: number) {
  for (const proc of processes.values())
    for (const held of proc.fds.values())
      if (held.kind === 'file' && held.memfsFd === actual) return;
  freeFd(actual);
}

function removeProcess(pid: number) {
  for (const [childPid, ownerPid] of reservedPids) {
    if (ownerPid === pid) reservedPids.delete(childPid);
  }
  const proc = processes.get(pid);
  if (!proc) return;
  for (const pw of proc.watchers.values()) closeKernelWatch(pw.base);
  proc.watchers.clear();
  proc.watchPendingEvents = 0;
  proc.watchPendingBytes = 0;
  proc.disposeTransport();
  proc.port.close();
  processes.delete(pid);
  const fileFds = new Set<number>();
  for (const held of proc.fds.values()) if (held.kind === 'file') fileFds.add(held.memfsFd);
  for (const actual of fileFds) closeUnownedDescriptor(actual);
  for (const [port, portOwner] of listeners) if (portOwner === pid) listeners.delete(port);
  maybeNotifyDrain(proc.input);
}

function pipeHasOpenReader(pipe: InputPipe): boolean {
  for (const proc of processes.values()) {
    const d = proc.fds.get(0);
    if (d && d.kind === 'stdin' && d.pipe === pipe) return true;
  }
  return false;
}

function inputEffectiveLimit(pipe: InputPipe): number {
  const pl = resourceLimits().child.pipeBytes;
  return pipe.terminal ? Math.min(pl, resourceLimits().child.terminalInputBytes) : pl;
}

function appendToPipe(pipe: InputPipe, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.length) {
    if (!pipe.chunks.length || pipe.tailSize === 65536) {
      pipe.chunks.push(new Uint8Array(65536));
      pipe.tailSize = 0;
    }
    const tail = pipe.chunks[pipe.chunks.length - 1];
    if (!tail) throw fault('EPROTO', 'Missing input tail');
    const count = Math.min(65536 - pipe.tailSize, bytes.length - offset);
    tail.set(bytes.subarray(offset, offset + count), pipe.tailSize);
    pipe.tailSize += count;
    offset += count;
  }
  pipe.size += bytes.length;
}

function notifyPipeReaders(pipe: InputPipe): void {
  for (const proc of processes.values()) {
    const d = proc.fds.get(0);
    if (d && d.kind === 'stdin' && d.pipe === pipe) {
      proc.port.postMessage({ type: 'stdin-ready', version: VERSION });
      if (proc.flow) notifyStdinFlow(proc.flow);
    }
  }
}

function inputCall(pid: number, op: string, args: unknown[], fromHost = false): unknown {
  const owner = processes.get(pid);
  if (!owner) throw fault('ESRCH', 'Input owner exited');
  const pipe = owner.input;
  if (op === 'stdin.rawMode') {
    if (typeof args[0] !== 'boolean') throw fault('EINVAL', 'Terminal raw mode must be boolean');
    const d = owner.fds.get(0);
    if (!d) throw fault('EBADF', 'Guest stdin is closed');
    if (d.kind !== 'stdin' || !d.pipe.terminal || owner.fileStdio.has(0))
      throw fault('ENOTTY', 'Input is not a terminal');
    const tp = d.pipe;
    const term = tp.terminal!;
    if (args[0] && term.hasBufferedLine() > 0 && !tp.ended) {
      // Switching to raw must surface any unterminated canonical line rather than stranding it.
      appendToPipe(tp, term.flushLine());
      term.setRaw(true);
      notifyPipeReaders(tp);
    } else {
      if (args[0] && tp.ended) term.flushLine();
      term.setRaw(args[0]);
    }
    return;
  }
  if (op === 'stdin.close') {
    const d = owner.fds.get(0);
    owner.fds.delete(0);
    owner.fileStdio.delete(0);
    if (d && d.kind === 'file') closeUnownedDescriptor(d.memfsFd);
    else if (d && d.kind === 'stdin') maybeNotifyDrain(d.pipe);
    return;
  }
  if (op === 'stdin.write') {
    const packet = args[0];
    const backpressure = fromHost && args[1] === true;
    if (!owner.inputWriter || pipe.ended || !pipeHasOpenReader(pipe))
      throw fault('EPIPE', 'Guest stdin is closed');
    if (packet !== null && (!(packet instanceof Uint8Array) || packet.length > 65536))
      throw fault('EINVAL', 'Invalid input packet');
    if (packet === null) {
      if (pipe.terminal && pipe.terminal.hasBufferedLine() > 0)
        appendToPipe(pipe, pipe.terminal.flushLine());
      pipe.ended = true;
    } else if (pipe.terminal) {
      // receive validates against the effective limit up front, so a ctrl-c
      // followed by oversized data cannot partially wipe queued input or fire
      // an interrupt before E2BIG.
      const received = pipe.terminal.receive(
        packet,
        pipe.size,
        pipe.eofPositions.length,
        inputEffectiveLimit(pipe),
      );
      if (received.interrupted) {
        pipe.chunks.length = 0;
        pipe.size = pipe.offset = pipe.tailSize = 0;
        pipe.consumed = 0;
        pipe.eofPositions.length = 0;
        self.postMessage({ type: 'terminal-interrupt', version: VERSION, pid });
      }
      const baseAbs = pipe.consumed + pipe.size;
      if (received.bytes.length > 0) appendToPipe(pipe, received.bytes);
      for (const off of received.eofOffsets) pipe.eofPositions.push(baseAbs + off);
    } else {
      const limit = resourceLimits().child.pipeBytes;
      if (pipe.size + packet.length > limit) {
        if (backpressure && pipe.size > 0 && packet.length <= limit) {
          pipe.blocked = true;
          return { blocked: true };
        }
        throw fault('E2BIG', 'Guest stdin buffer exceeds limit');
      }
      if (packet.length > 0) appendToPipe(pipe, packet);
    }
    notifyPipeReaders(pipe);
    return backpressure ? { blocked: false } : undefined;
  }
  if (op === 'stdin.read') {
    const length = args[0];
    const desc = owner.fds.get(0);
    if (!desc || desc.kind === 'output') throw makeFsError('EBADF', 'read');
    if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > 65536)
      throw fault('EINVAL', 'Invalid input read size');
    if (desc.kind === 'file') {
      const file = volume.fds[desc.memfsFd];
      if (!file || (file.flags & 3) === O_WRONLY) throw makeFsError('EBADF', 'read');
      if (file.node.isDirectory()) throw makeFsError('EISDIR', 'read');
      if (!file.node.isFile()) throw makeFsError('EBADF', 'read');
      if (length === 0) return new Uint8Array();
      const acc = requireAcc(file.node);
      const start = normalizeCursor(file.position);
      if (start >= acc.bytes) return null;
      const toRead = Math.min(length, acc.bytes - start);
      file.node._atime = new Date();
      file.position = start + toRead;
      return acc.buf.slice(start, start + toRead);
    }
    if (length === 0) return new Uint8Array();
    if (pipeReadableBytes(desc.pipe) > 0) return drainInputPipe(desc.pipe, length);
    if (consumeLeadingEof(desc.pipe) || desc.pipe.ended) return null;
    return false;
  }
  throw fault('ENOSYS', 'Unsupported input operation');
}

const PROC_WATCH_TOTAL_EVENTS = 16384;
const PROC_WATCH_TOTAL_BYTES = 8 * 1024 * 1024;
const PROC_WATCH_INFLIGHT = 64;

function flushProcWatch(owner: ProcState, pw: ProcessWatch): void {
  while (pw.inflight < PROC_WATCH_INFLIGHT && pw.queue.size > 0 && !pw.base.closed) {
    const first = pw.queue.entries().next().value as [string | null, QueuedWatchEvent];
    pw.queue.delete(first[0]);
    const ev = first[1];
    pw.inflight++;
    pw.inflightBytes.push(ev.bytes);
    owner.port.postMessage({
      type: 'watch',
      version: VERSION,
      id: pw.id,
      event: ev.event,
      filename: ev.filename,
    });
  }
}

function dropProcWatchAccounting(owner: ProcState, pw: ProcessWatch): void {
  const dropped = pw.queue.size + pw.inflightBytes.length;
  let droppedBytes = 0;
  for (const ev of pw.queue.values()) droppedBytes += ev.bytes;
  for (const b of pw.inflightBytes) droppedBytes += b;
  pw.queue.clear();
  pw.inflightBytes.length = 0;
  pw.inflight = 0;
  if (dropped > 0) {
    owner.watchPendingEvents = Math.max(0, owner.watchPendingEvents - dropped);
    owner.watchPendingBytes = Math.max(0, owner.watchPendingBytes - droppedBytes);
  }
}

function syscall(pid: number, op: string, args: unknown[]): unknown {
  if (op === 'lseek') return lseekDescriptor(pid, args);
  if (op === 'fd.getAppend') {
    const owner = processes.get(pid);
    if (!owner) throw fault('ESRCH', 'Process exited');
    const { desc } = resolveFd(owner, args[0], 'fcntl');
    return desc.kind === 'file' && (volume.fds[desc.memfsFd]!.flags & O_APPEND) !== 0;
  }
  if (op === 'fd.pollRead') {
    const owner = processes.get(pid);
    if (!owner) throw fault('ESRCH', 'Process exited');
    const { desc } = resolveFd(owner, args[0], 'poll');
    if (desc.kind === 'output') return { ready: true, nbytes: 0, hangup: true };
    if (desc.kind === 'file') {
      const file = volume.fds[desc.memfsFd]!;
      const sz = file.node.isFile() ? requireAcc(file.node).bytes : 0;
      const pos = normalizeCursor(file.position);
      const nb = sz > pos ? sz - pos : 0;
      return { ready: true, nbytes: nb, hangup: nb === 0 };
    }
    const rb = pipeReadableBytes(desc.pipe);
    if (rb > 0) return { ready: true, nbytes: rb, hangup: false };
    const atEof =
      desc.pipe.ended ||
      (desc.pipe.eofPositions.length > 0 && desc.pipe.eofPositions[0]! <= desc.pipe.consumed);
    return { ready: atEof, nbytes: 0, hangup: atEof };
  }
  if (op === 'wasi.validateMoved') {
    if (!processes.has(pid)) throw fault('ESRCH', 'Process exited');
    const abs = normalizePathArg(args[0], 'rename');
    const depth = args[1];
    if (typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0)
      throw makeFsError('EINVAL', 'rename', abs);
    const top = lookupPath(abs, false, false, false, false, false, 'rename', abs).link!;
    // Permission-agnostic descendant walk so unreadable subtrees cannot spuriously block
    // rename or hide escaping pre-existing symlinks from unjailed preopen validation.
    const stack: Array<{ link: KLink; depth: number }> = [{ link: top, depth }];
    const seen = new Set<KLink>();
    let ops = 0;
    while (stack.length > 0) {
      if (++ops > 400000) throw makeFsError('ELOOP', 'rename', abs);
      const cur = stack.pop()!;
      if (seen.has(cur.link)) continue;
      seen.add(cur.link);
      const nd = cur.link.getNode();
      if (nd.isSymlink()) {
        const tgt = typeof nd.symlink === 'string' ? nd.symlink : '';
        if (tgt.startsWith('/') || tgt.includes('\0')) return false;
        let ups = 0;
        let seenNormal = false;
        for (const sg of tgt.split('/').filter(Boolean)) {
          if (sg === '.') continue;
          if (sg === '..') {
            if (seenNormal) return false;
            ups++;
          } else seenNormal = true;
        }
        if (ups > cur.depth) return false;
      } else if (nd.isDirectory()) {
        for (const [nm, ch] of cur.link.children) {
          if (++ops > 400000) throw makeFsError('ELOOP', 'rename', abs);
          if (ch && nm !== '.' && nm !== '..') stack.push({ link: ch, depth: cur.depth + 1 });
        }
      }
    }
    return true;
  }
  if (op === 'stdio.prepare') {
    const owner = processes.get(pid);
    if (!owner) throw fault('ESRCH', 'Process exited');
    const stdio = args[0];
    if (!isStdioBindings(stdio)) throw fault('EINVAL', 'Invalid stdio bindings');
    let needed = 0;
    const actuals = stdio.map((binding, index) => {
      if (binding === null) return null;
      const source = binding === 'inherit' ? index : binding;
      if (source >= ALIAS_BASE) throw fault('EBADF', 'Descriptor not owned by process');
      const desc = owner.fds.get(source);
      if (!desc) throw fault('EBADF', 'Descriptor not owned by process');
      if (desc.kind === 'file') {
        if (!volume.fds[desc.memfsFd]) throw fault('EBADF', 'Descriptor is closed');
        needed++;
        return desc.memfsFd;
      }
      return null;
    });
    const aliasCap = Math.max(64, resourceLimits().filesystem.maxOpenDescriptors * 4);
    if (needed > 0 && owner.fds.size + needed > aliasCap)
      throw fault('EMFILE', `Process descriptor table exceeds ${aliasCap} limit`, {
        kind: 'limit',
        limit: aliasCap,
        actual: owner.fds.size + needed,
      });
    if (nextDescriptorAlias > Number.MAX_SAFE_INTEGER - 3)
      throw fault('E2BIG', 'Descriptor alias range exhausted');
    const prepared: StdioBindings = [...stdio];
    for (const [index, actual] of actuals.entries()) {
      if (actual === null) continue;
      const alias = nextDescriptorAlias++;
      owner.fds.set(alias, { kind: 'file', memfsFd: actual });
      prepared[index] = alias;
    }
    return prepared;
  }
  if (op.startsWith('stdin.')) return inputCall(pid, op, args);
  if (op === 'watch.ack') {
    const owner = processes.get(pid);
    if (!owner) throw fault('ESRCH', 'Process exited');
    if (args.length % 2 !== 0) throw fault('EINVAL', 'Invalid watch ack');
    for (let i = 0; i < args.length; i += 2) {
      const wid = args[i];
      const cnt = args[i + 1];
      if (
        typeof wid !== 'number' ||
        !Number.isSafeInteger(wid) ||
        typeof cnt !== 'number' ||
        !Number.isSafeInteger(cnt) ||
        cnt < 0
      )
        throw fault('EINVAL', 'Invalid watch ack');
      const pw = owner.watchers.get(wid);
      if (!pw) continue;
      const acked = Math.min(cnt, pw.inflightBytes.length);
      let freed = 0;
      for (let k = 0; k < acked; k++) freed += pw.inflightBytes[k]!;
      if (acked > 0) {
        pw.inflightBytes.splice(0, acked);
        pw.inflight = pw.inflightBytes.length;
        owner.watchPendingEvents = Math.max(0, owner.watchPendingEvents - acked);
        owner.watchPendingBytes = Math.max(0, owner.watchPendingBytes - freed);
        flushProcWatch(owner, pw);
      }
    }
    return;
  }
  if (op === 'watch' || op === 'unwatch') {
    const owner = processes.get(pid);
    if (!owner) throw fault('ESRCH', 'Process exited');
    const [id, filename, recursive, encoding] = args;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1)
      throw fault('EINVAL', 'Invalid watcher id');
    if (op === 'unwatch') {
      const pw = owner.watchers.get(id);
      if (pw) {
        closeKernelWatch(pw.base);
        dropProcWatchAccounting(owner, pw);
        owner.watchers.delete(id);
      }
      return;
    }
    if (
      typeof filename !== 'string' ||
      !filename.startsWith('/') ||
      typeof recursive !== 'boolean' ||
      (encoding !== 'utf8' && encoding !== 'buffer')
    )
      throw fault('EINVAL', 'Invalid watcher request');
    const abs = normalizePathArg(filename, 'watch');
    if (owner.watchers.has(id)) throw fault('EEXIST', 'Watcher id is already owned');
    if (owner.watchers.size >= resourceLimits().filesystem.processWatchers)
      throw fault('E2BIG', 'Watcher limit exceeded');
    const box: { pw?: ProcessWatch } = {};
    const base = startKernelWatch(abs, recursive, encoding, (event, name) => {
      const pw = box.pw;
      if (!pw || pw.base.closed) return;
      const key =
        name === null
          ? null
          : typeof name === 'string'
            ? name
            : Buffer.from(name.buffer, name.byteOffset, name.byteLength).toString('utf8');
      // Coalesce queued events per path (rename subsumes change); reinsert at tail for recency.
      const existing = pw.queue.get(key);
      if (existing) {
        if (event === 'rename') existing.event = 'rename';
        pw.queue.delete(key);
        pw.queue.set(key, existing);
        return;
      }
      const nameBytes =
        name === null
          ? 0
          : typeof name === 'string'
            ? Buffer.byteLength(name, 'utf8')
            : name.byteLength;
      const cost = 64 + nameBytes;
      // Silent drop on overflow (like kernel IN_Q_OVERFLOW) rather than unbounded
      // postMessage flooding or an uncaught `error` killing default fs.watch(cb).
      if (
        owner.watchPendingEvents >= PROC_WATCH_TOTAL_EVENTS ||
        owner.watchPendingBytes + cost > PROC_WATCH_TOTAL_BYTES
      )
        return;
      owner.watchPendingEvents += 1;
      owner.watchPendingBytes += cost;
      pw.queue.set(key, { event, filename: name, key, bytes: cost });
      flushProcWatch(owner, pw);
    });
    box.pw = { id, base, inflight: 0, inflightBytes: [], queue: new Map() };
    owner.watchers.set(id, box.pw);
    return;
  }
  if (op.startsWith('fs.')) return filesystem(pid, op.slice(3), args);
  if (op === 'listen') {
    const desired = args[0];
    if (typeof desired !== 'number' || !Number.isInteger(desired) || desired < 0 || desired > 65535)
      throw fault('EINVAL', 'Invalid port');
    let port = desired;
    if (port === 0) {
      let found = 0;
      for (let p = 3000; p <= 65535; p++) {
        if (!listeners.has(p)) {
          found = p;
          break;
        }
      }
      if (found === 0) {
        for (let p = 1024; p < 3000; p++) {
          if (!listeners.has(p)) {
            found = p;
            break;
          }
        }
      }
      if (found === 0) throw fault('EADDRINUSE', 'No ephemeral virtual ports available');
      port = found;
    }
    if (listeners.has(port)) throw fault('EADDRINUSE', 'Virtual port already in use');
    listeners.set(port, pid);
    return port;
  }
  if (op === 'proc.allocPid') {
    const reserved = Atomics.add(pidCounter, 0, 1);
    reservedPids.set(reserved, pid);
    return reserved;
  }
  if (op === 'closeServer') {
    const port = args[0];
    if (typeof port !== 'number' || listeners.get(port) !== pid)
      throw fault('EINVAL', 'Listener not owned by process');
    listeners.delete(port);
    return;
  }
  throw fault('ENOSYS', `Unsupported syscall: ${op}`);
}

function createDefaultPidCounter(): Int32Array {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.store(view, 0, 2);
  return view;
}

let pidCounter: Int32Array = createDefaultPidCounter();
const reservedPids = new Map<number, number>();

function attach(
  pid: number,
  shared: SharedArrayBuffer,
  port: MessagePort,
  piped: unknown,
  inherited: unknown,
  descriptorParent: unknown,
  stdio: unknown,
  terminal: unknown,
  flow: unknown,
  sabRequests?: unknown,
  fsEpoch?: unknown,
) {
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    processes.has(pid) ||
    shared.byteLength !== HEADER_BYTES + CAPACITY ||
    (flow !== undefined && !isFlowBuffer(flow)) ||
    (fsEpoch !== undefined && !isFsEpochBuffer(fsEpoch))
  )
    throw fault('EINVAL', 'Invalid process channel');
  if (reservedPids.has(pid)) {
    if (reservedPids.get(pid) !== descriptorParent) {
      throw fault('EACCES', 'Reserved process identifier belongs to another parent');
    }
    reservedPids.delete(pid);
  }
  const maxProcesses = resourceLimits().child.maxProcesses;
  if (processes.size >= maxProcesses)
    throw fault('EAGAIN', `Process count exceeds ${maxProcesses} process limit`, {
      kind: 'limit',
      limit: maxProcesses,
      actual: processes.size + 1,
    });
  if (
    typeof piped !== 'boolean' ||
    typeof terminal !== 'boolean' ||
    (terminal && !piped) ||
    (piped && inherited !== undefined) ||
    (inherited !== undefined && typeof inherited !== 'number')
  )
    throw fault('EINVAL', 'Invalid input attachment');
  const inhDesc = typeof inherited === 'number' ? processes.get(inherited)?.fds.get(0) : undefined;
  if (inherited !== undefined && (!inhDesc || inhDesc.kind !== 'stdin'))
    throw fault('EBADF', 'Inherited input is closed');
  if (
    !isStdioBindings(stdio) ||
    (descriptorParent !== undefined &&
      (typeof descriptorParent !== 'number' || !Number.isSafeInteger(descriptorParent)))
  )
    throw fault('EINVAL', 'Invalid stdio attachment');
  const parent = typeof descriptorParent === 'number' ? processes.get(descriptorParent) : undefined;
  const fds = new Map<number, KernelDescriptor>();
  const fileStdio = new Set<number>();
  for (const [index, binding] of stdio.entries()) {
    if (binding === null) continue;
    if (!parent) throw fault('EBADF', 'Missing descriptor parent');
    const src = binding === 'inherit' ? index : binding;
    const desc = parent.fds.get(src);
    if (!desc) {
      // stdio.prepare validated presence but does not alias non-file outputs
      // (and unpiped thread startup uses [null, inherit, inherit] without
      // prepare). If closed concurrently, output routes per normal binding;
      // missing inherited stdin or aliases still fail.
      if (src >= 1 && src < 3 && index !== 0) continue;
      throw fault('EBADF', 'Inherited descriptor is closed');
    }
    if (desc.kind === 'file') {
      if (!volume.fds[desc.memfsFd]) throw fault('EBADF', 'Inherited descriptor is closed');
      fds.set(index, { kind: 'file', memfsFd: desc.memfsFd });
      fileStdio.add(index);
    } else if (index === 0 ? desc.kind !== 'stdin' : desc.kind !== 'output') {
      throw fault('EBADF', 'Invalid inherited stdio kind');
    }
  }
  if (!fds.has(0) && stdio[0] !== null && inherited === undefined)
    throw fault('EINVAL', 'Invalid input attachment');
  if (fds.has(0) && inherited !== undefined) throw fault('EINVAL', 'Invalid input attachment');
  const input: InputPipe =
    inhDesc && inhDesc.kind === 'stdin'
      ? inhDesc.pipe
      : {
          chunks: [],
          offset: 0,
          size: 0,
          ended: !piped,
          tailSize: 0,
          consumed: 0,
          eofPositions: [],
          terminal: terminal ? new TerminalInput() : undefined,
          ...(piped ? { writerPid: pid } : {}),
        };
  const now = Date.now();
  const stamp = (): NonFileStamp => ({
    atimeMs: now,
    mtimeMs: now,
    ctimeMs: now,
    birthtimeMs: now,
  });
  for (let index = 0; index < 3; index++) {
    if (fds.has(index)) continue;
    const binding = stdio[index];
    const sourceSlot = binding === 'inherit' ? index : binding;
    const parentDesc = sourceSlot !== null && parent ? parent.fds.get(sourceSlot) : undefined;
    const tty =
      Boolean(terminal) ||
      (parentDesc !== undefined && parentDesc.kind !== 'file' && parentDesc.tty);
    if (index === 0) fds.set(0, { kind: 'stdin', pipe: input, tty, ...stamp() });
    else
      fds.set(index, {
        kind: 'output',
        stream: index === 1 ? 'stdout' : 'stderr',
        tty,
        ...stamp(),
      });
  }
  const responder = createSyscallResponder(
    shared,
    (op, args) => syscall(pid, op, args),
    guestMaxPayloadBytes,
    { sabRequests: sabRequests === true },
  );
  const fsEpochView = isFsEpochBuffer(fsEpoch) ? new BigUint64Array(fsEpoch) : undefined;
  if (fsEpochView) {
    Atomics.store(fsEpochView, 0, fsEpochCounter);
  }
  processes.set(pid, {
    port,
    fds,
    fileStdio,
    watchers: new Map(),
    watchPendingEvents: 0,
    watchPendingBytes: 0,
    input,
    inputWriter: piped,
    ...(isFlowBuffer(flow) ? { flow: new Int32Array(flow) } : {}),
    ...(fsEpochView ? { fsEpoch: fsEpochView } : {}),
    disposeTransport: () => responder.dispose(),
  });
  port.onmessage = (event: MessageEvent<unknown>) => {
    try {
      responder.handleMessage(event.data);
    } catch {
      // Malformed or OOM guest traffic must not crash the shared kernel Worker;
      // un-replied the caller times out and poisons its channel.
    }
  };
  return [...fileStdio];
}

function executeAtomicMount(rawFiles: unknown): void {
  // Every entry is validated and fully canonicalized with bounded symlink
  // following before any write/truncate/mkdir, so permission, NUL/type conflict,
  // loop or quota failures leave the volume unmodified.
  const mountEntries = parseMountEntries(rawFiles);
  if (mountEntries.length === 0) return;

  const root = volume.root;
  const plannedDirs = new Set<string>();
  const plannedNewFiles = new Map<
    string,
    { bytes: Uint8Array; mode?: number; writable: boolean }
  >();
  const plannedExistingFiles = new Map<
    KNode,
    { bytes: Uint8Array; mode?: number; writable: boolean }
  >();

  for (const { path: entryPath, data, mode } of mountEntries) {
    if (entryPath.includes('\0')) throw fault('EINVAL', 'Invalid mounted file');
    if (entryPath.length > MAX_PATH_BYTES || Buffer.byteLength(entryPath, 'utf8') > MAX_PATH_BYTES)
      throw fault('ENAMETOOLONG', 'Mounted path is too long');
    const parts = entryPath.split('/').filter(Boolean);
    if (
      parts.length === 0 ||
      entryPath.endsWith('/') ||
      parts[parts.length - 1] === '.' ||
      parts[parts.length - 1] === '..'
    )
      throw fault('EISDIR', 'Illegal operation on a directory');

    // Only missing non-final segments of the original path may be synthesized as
    // directories; segments introduced by symlink targets follow standard dangling
    // semantics so link-target `..` is not pre-collapsed against caller joins and
    // per-entry resolution is independent of cross-entry ordering. Spurious mkdirs
    // undone by `..` are popped off newChain before recording.
    const work: Array<{ name: string; creatable: boolean }> = [];
    for (let i = parts.length - 1; i >= 0; i--)
      work.push({ name: parts[i]!, creatable: i < parts.length - 1 });
    let realCur = root;
    const newChain: string[] = [];
    let links = 0;
    let ops = 0;
    let finalExisting: KNode | undefined;
    let finalName = '';

    while (work.length > 0) {
      if (++ops > 200000) throw fault('ELOOP', 'Too many path symbolic links');
      const ws = work.pop()!;
      const last = work.length === 0;
      if (newChain.length === 0 && !realCur.getNode().canExecute())
        throw fault('EACCES', 'Permission denied');
      if (ws.name === '.') {
        if (last) throw fault('EISDIR', 'Illegal operation on a directory');
        continue;
      }
      if (ws.name === '..') {
        if (newChain.length > 0) newChain.pop();
        else if (realCur !== root && realCur.parent) realCur = realCur.parent;
        if (last) throw fault('EISDIR', 'Illegal operation on a directory');
        continue;
      }
      if (newChain.length > 0) {
        if (last) {
          finalName = ws.name;
          break;
        }
        if (!ws.creatable) throw fault('ENOENT', 'Path does not exist');
        newChain.push(ws.name);
        continue;
      }
      const ch = realCur.children.get(ws.name);
      if (!ch) {
        if (last) {
          finalName = ws.name;
          break;
        }
        if (!ws.creatable) throw fault('ENOENT', 'Path does not exist');
        newChain.push(ws.name);
        continue;
      }
      const nd = ch.getNode();
      if (nd.isSymlink()) {
        if (++links > MAX_SYMLINK_HOPS) throw fault('ELOOP', 'Too many path symbolic links');
        const tgt = nd.symlink;
        if (typeof tgt !== 'string' || tgt.length === 0 || tgt.includes('\0'))
          throw fault('ENOENT', 'Path does not exist');
        if (last && tgt.endsWith('/')) throw fault('EISDIR', 'Illegal operation on a directory');
        const tparts = tgt.split('/').filter(Boolean);
        if (last && tparts.length === 0) throw fault('EISDIR', 'Illegal operation on a directory');
        for (let ti = tparts.length - 1; ti >= 0; ti--)
          work.push({ name: tparts[ti]!, creatable: false });
        if (tgt.startsWith('/')) realCur = root;
        continue;
      }
      if (last) {
        if (!nd.isFile()) throw fault('EISDIR', 'Illegal operation on a directory');
        finalExisting = nd;
        break;
      }
      if (!nd.isDirectory()) throw fault('ENOTDIR', 'Path component is not a directory');
      realCur = ch;
    }

    const bytes = typeof data === 'string' ? utf8Encoder.encode(data) : data;
    if (bytes.byteLength > MAX_FILE_BYTES)
      throw fault('ENOSPC', 'Mounted file exceeds per-file hard limit', {
        kind: 'limit',
        limit: MAX_FILE_BYTES,
        actual: bytes.byteLength,
      });
    if (finalExisting) {
      const prevPlan = plannedExistingFiles.get(finalExisting);
      const currentlyWritable = prevPlan ? prevPlan.writable : finalExisting.canWrite();
      if (!currentlyWritable) throw fault('EACCES', 'Permission denied');
      const finalMode = mode !== undefined ? mode : prevPlan?.mode;
      const nextWritable = mode !== undefined ? (mode & 0o200) !== 0 : currentlyWritable;
      plannedExistingFiles.set(finalExisting, { bytes, mode: finalMode, writable: nextWritable });
    } else {
      if (!finalName) throw fault('EISDIR', 'Illegal operation on a directory');
      if (!realCur.getNode().canWrite()) throw fault('EACCES', 'Permission denied');
      if (linkDepth(realCur) + newChain.length + 1 > MAX_PATH_DEPTH)
        throw fault('ENAMETOOLONG', 'Mounted path is too deep');
      let curAbs = linkAbsPath(realCur);
      for (const seg of newChain) {
        curAbs = curAbs === '/' ? '/' + seg : curAbs + '/' + seg;
        if (plannedNewFiles.has(curAbs))
          throw fault('ENOTDIR', 'Path component is not a directory');
        plannedDirs.add(curAbs);
      }
      const targetAbs = curAbs === '/' ? '/' + finalName : curAbs + '/' + finalName;
      if (Buffer.byteLength(targetAbs, 'utf8') > MAX_PATH_BYTES)
        throw fault('ENAMETOOLONG', 'Mounted path is too long');
      if (plannedDirs.has(targetAbs)) throw fault('EISDIR', 'Illegal operation on a directory');
      const prevNew = plannedNewFiles.get(targetAbs);
      if (prevNew && !prevNew.writable) throw fault('EACCES', 'Permission denied');
      const finalMode = mode !== undefined ? mode : prevNew?.mode;
      const nextWritable =
        mode !== undefined ? (mode & 0o200) !== 0 : prevNew ? prevNew.writable : true;
      plannedNewFiles.set(targetAbs, { bytes, mode: finalMode, writable: nextWritable });
    }
  }

  ensureDescriptorQuota(volume);
  ensureInodeQuota(volume, plannedDirs.size + plannedNewFiles.size);
  let byteDelta = 0;
  for (const plan of plannedNewFiles.values()) byteDelta += plan.bytes.byteLength;
  for (const [nd, plan] of plannedExistingFiles)
    byteDelta += plan.bytes.byteLength - requireAcc(nd).bytes;
  ensureByteQuota(volume, byteDelta);

  const usedBuffers = new Set<ArrayBufferLike>();
  const ownBytes = (b: Uint8Array): Uint8Array => {
    if (b.byteLength === 0) return EMPTY_BYTES;
    if (
      b.byteOffset === 0 &&
      b.byteLength === b.buffer.byteLength &&
      !(b.buffer instanceof SharedArrayBuffer) &&
      !usedBuffers.has(b.buffer)
    ) {
      usedBuffers.add(b.buffer);
      return b.constructor === Uint8Array ? b : new Uint8Array(b.buffer, 0, b.byteLength);
    }
    return new Uint8Array(b);
  };
  const preparedExisting: Array<{ acc: NodeAccounting; buf: Uint8Array; mode?: number }> = [];
  for (const [nd, plan] of plannedExistingFiles)
    preparedExisting.push({ acc: requireAcc(nd), buf: ownBytes(plan.bytes), mode: plan.mode });
  const preparedNew: Array<{ path: string; buf: Uint8Array; mode?: number }> = [];
  for (const [cp, plan] of plannedNewFiles)
    preparedNew.push({ path: cp, buf: ownBytes(plan.bytes), mode: plan.mode });

  // Shrink existing targets first so in-flight usage never exceeds quota.
  for (const pe of preparedExisting) {
    if (pe.buf.byteLength < pe.acc.bytes) {
      pe.acc.buf = EMPTY_BYTES;
      commitNodeBytes(pe.acc, 0);
    }
  }
  const dirCache = new Map<string, KLink>();
  dirCache.set('/', root);
  const getDir = (pp: string): KLink => {
    const hit = dirCache.get(pp);
    if (hit) return hit;
    let cur = root;
    let built = '';
    for (const seg of pp.slice(1).split('/')) {
      built += '/' + seg;
      let next = dirCache.get(built);
      if (!next) {
        next = cur.children.get(seg)!;
        dirCache.set(built, next);
      }
      cur = next;
    }
    return cur;
  };
  const sortedDirs = [...plannedDirs].sort((a, b) => a.length - b.length);
  for (const dir of sortedDirs) {
    const slash = dir.lastIndexOf('/');
    const parent = getDir(slash === 0 ? '/' : dir.slice(0, slash));
    dirCache.set(
      dir,
      addChildLink(parent, dir.slice(slash + 1), volume.createNode(S_IFDIR | 0o777)),
    );
  }
  for (const pe of preparedExisting) {
    pe.acc.buf = pe.buf;
    commitNodeBytes(pe.acc, pe.buf.byteLength);
    if (pe.mode !== undefined) pe.acc.node.mode = S_IFREG | (pe.mode & 0o7777);
    touchNode(pe.acc);
  }
  for (const pn of preparedNew) {
    const slash = pn.path.lastIndexOf('/');
    const parent = getDir(slash === 0 ? '/' : pn.path.slice(0, slash));
    const nd = volume.createNode(S_IFREG | (pn.mode !== undefined ? pn.mode & 0o7777 : 0o666));
    const acc = requireAcc(nd);
    acc.buf = pn.buf;
    acc.bytes = pn.buf.byteLength;
    addChildLink(parent, pn.path.slice(slash + 1), nd);
    if (acc.bytes > 0) fireChangeForNode(acc);
  }
}

function executeInstallCommit(request: Record<string, unknown>): void {
  const cwd = request.cwd;
  if (typeof cwd !== 'string' || !cwd.startsWith('/') || cwd.includes('\0'))
    throw fault('EINVAL', 'Invalid install cwd');
  if (cwd.length > MAX_PATH_BYTES || Buffer.byteLength(cwd, 'utf8') > MAX_PATH_BYTES)
    throw fault('ENAMETOOLONG', 'Install cwd is too long');
  const cwdParts = cwd === '/' ? [] : cwd.split('/').slice(1);
  for (const seg of cwdParts)
    if (!seg || seg === '.' || seg === '..') throw fault('EINVAL', 'Invalid install cwd');
  if (!record(request.files) || request.files instanceof Uint8Array || Array.isArray(request.files))
    throw fault('EINVAL', 'Invalid install files');
  if (!Array.isArray(request.executables) || !Array.isArray(request.links))
    throw fault('EINVAL', 'Invalid install commit request');

  // Strict lstat walk: a guest-planted symlink at or above cwd/node_modules
  // cannot redirect pruned or installed writes outside `<cwd>/node_modules`.
  let cwdLink = volume.root;
  for (const seg of cwdParts) {
    if (!cwdLink.getNode().canExecute()) throw fault('EACCES', 'Permission denied');
    const next = cwdLink.children.get(seg);
    if (!next) throw fault('ENOENT', 'Install cwd does not exist');
    const nd = next.getNode();
    if (nd.isSymlink()) throw fault('ELOOP', 'Install cwd or ancestor must not be a symlink');
    if (!nd.isDirectory()) throw fault('ENOTDIR', 'Install cwd component is not a directory');
    cwdLink = next;
  }
  if (!cwdLink.getNode().canExecute() || !cwdLink.getNode().canWrite())
    throw fault('EACCES', 'Permission denied');

  const nmPath = (cwd === '/' ? '' : cwd) + '/node_modules';
  const nmPrefix = nmPath + '/';
  const maxInodes = resourceLimits().filesystem.maxInodes;
  const fileEntries = Object.entries(request.files);
  const enospcInodes = (actual: number): never => {
    throw fault('ENOSPC', `Filesystem inode count exceeds ${maxInodes} inode limit`, {
      kind: 'limit',
      limit: maxInodes,
      actual,
    });
  };
  if (fileEntries.length > maxInodes) enospcInodes(fileEntries.length);
  if (request.links.length > maxInodes) enospcInodes(request.links.length);
  if (request.executables.length > fileEntries.length)
    throw fault('EINVAL', 'Invalid install executable');
  const execSet = new Set<string>();
  for (const ep of request.executables as unknown[]) {
    if (typeof ep !== 'string' || !Object.hasOwn(request.files, ep))
      throw fault('EINVAL', 'Invalid install executable');
    execSet.add(ep);
  }

  const plannedDirs = new Set<string>();
  const plannedLeaves = new Set<string>();
  const baseDepth = cwdParts.length;
  const validateAbs = (abs: string) => {
    if (abs.includes('\0') || !abs.startsWith(nmPrefix) || abs.endsWith('/'))
      throw fault('EINVAL', 'Install path outside node_modules');
    if (abs.length > MAX_PATH_BYTES || Buffer.byteLength(abs, 'utf8') > MAX_PATH_BYTES)
      throw fault('ENAMETOOLONG', 'Installed path is too long');
    const segs = abs.slice(nmPrefix.length).split('/');
    for (const s of segs)
      if (!s || s === '.' || s === '..') throw fault('EINVAL', 'Invalid install path');
    if (baseDepth + 1 + segs.length > MAX_PATH_DEPTH)
      throw fault('ENAMETOOLONG', 'Installed path is too deep');
    if (plannedLeaves.has(abs) || plannedDirs.has(abs))
      throw fault('EINVAL', 'Conflicting install paths');
    plannedLeaves.add(abs);
    plannedDirs.add(nmPath);
    let built = nmPath;
    for (let si = 0; si < segs.length - 1; si++) {
      built += '/' + segs[si]!;
      if (plannedLeaves.has(built)) throw fault('EINVAL', 'Conflicting install paths');
      plannedDirs.add(built);
    }
    const tot = plannedLeaves.size + plannedDirs.size;
    if (tot > maxInodes) enospcInodes(tot);
  };

  let newBytes = 0;
  for (const [abs, data] of fileEntries) {
    if (!(data instanceof Uint8Array)) throw fault('EINVAL', 'Invalid install file');
    validateAbs(abs);
    if (data.byteLength > MAX_FILE_BYTES)
      throw fault('ENOSPC', `File size exceeds ${MAX_FILE_BYTES} byte hard limit`, {
        kind: 'limit',
        limit: MAX_FILE_BYTES,
        actual: data.byteLength,
      });
    newBytes += data.byteLength;
  }
  const plannedLinks: Array<{ abs: string; target: string; tBytes: number }> = [];
  for (const lp of request.links as unknown[]) {
    if (
      !Array.isArray(lp) ||
      lp.length !== 2 ||
      typeof lp[0] !== 'string' ||
      typeof lp[1] !== 'string'
    )
      throw fault('EINVAL', 'Invalid install symlink');
    validateAbs(lp[0]);
    const tgt = lp[1];
    if (tgt.length === 0 || tgt.includes('\0'))
      throw fault('EINVAL', 'Invalid install symlink target');
    const tBytes = Buffer.byteLength(tgt, 'utf8');
    if (tBytes > MAX_SYMLINK_BYTES) throw fault('ENAMETOOLONG', 'Install symlink target too long');
    newBytes += tBytes;
    plannedLinks.push({ abs: lp[0], target: tgt, tBytes });
  }

  const existingNm = cwdLink.children.get('node_modules');
  let freedLinks = 0;
  let freedInodes = 0;
  let freedBytes = 0;
  if (existingNm) {
    const linkCounts = new Map<NodeAccounting, number>();
    const q: KLink[] = [existingNm];
    const seen = new Set<KLink>();
    while (q.length > 0) {
      const c = q.pop()!;
      if (seen.has(c)) throw fault('EIO', 'Filesystem graph contains a cycle');
      seen.add(c);
      if (reachableLinks.has(c)) {
        freedLinks++;
        const acc = nodeAccountings.get(c.getNode());
        if (acc) linkCounts.set(acc, (linkCounts.get(acc) ?? 0) + 1);
      }
      if (c.getNode().isDirectory()) {
        for (const [nm, ch] of c.children) if (ch && nm !== '.' && nm !== '..') q.push(ch);
      }
    }
    for (const [acc, cnt] of linkCounts) {
      if (acc.counted && acc.fds === 0 && acc.links === cnt) {
        freedInodes++;
        freedBytes += acc.bytes;
      }
    }
  }
  const addCount = plannedDirs.size + plannedLeaves.size;
  if (addCount > 0) ensureDescriptorQuota(volume);
  ensureInodeQuota(volume, addCount - freedInodes, addCount - freedLinks);
  ensureByteQuota(volume, newBytes - freedBytes);
  if (getVolumeUsage(volume).nextIno + addCount >= Number.MAX_SAFE_INTEGER)
    throw fault('ENOSPC', 'Inode range exhausted', { kind: 'limit' });

  const usedBuffers = new Set<ArrayBufferLike>();
  const preparedFiles: Array<{ abs: string; buf: Uint8Array; mode: number }> = [];
  for (const [abs, raw] of fileEntries) {
    const b = raw as Uint8Array;
    let buf: Uint8Array;
    if (b.byteLength === 0) {
      buf = EMPTY_BYTES;
    } else if (
      b.byteOffset === 0 &&
      b.byteLength === b.buffer.byteLength &&
      !(b.buffer instanceof SharedArrayBuffer) &&
      !usedBuffers.has(b.buffer)
    ) {
      usedBuffers.add(b.buffer);
      buf = b.constructor === Uint8Array ? b : new Uint8Array(b.buffer, 0, b.byteLength);
    } else {
      buf = new Uint8Array(b);
    }
    preparedFiles.push({ abs, buf, mode: execSet.has(abs) ? 0o755 : 0o666 });
  }
  const sortedDirs = [...plannedDirs].sort((a, b) => a.length - b.length);

  // Fully validated and pre-allocated: apply prune then populate so any pre-commit
  // failure leaves the prior tree intact and a successful commit leaves no stale
  // package/bin residue and no window between files and their execute/symlink metadata.
  if (existingNm) {
    if (existingNm.getNode().isDirectory()) removeTree(cwdLink, existingNm);
    else unlinkOne(cwdLink, existingNm, true);
  }
  if (addCount === 0) return;

  const dirCache = new Map<string, KLink>();
  dirCache.set(cwd === '/' ? '/' : cwd, cwdLink);
  const parentOf = (abs: string): KLink => {
    const slash = abs.lastIndexOf('/');
    const p = dirCache.get(slash === 0 ? '/' : abs.slice(0, slash));
    if (!p) throw fault('EIO', 'Install commit directory ordering violated');
    return p;
  };
  for (const dir of sortedDirs) {
    dirCache.set(
      dir,
      addChildLink(
        parentOf(dir),
        dir.slice(dir.lastIndexOf('/') + 1),
        volume.createNode(S_IFDIR | 0o777),
      ),
    );
  }
  for (const pf of preparedFiles) {
    const nd = volume.createNode(S_IFREG | pf.mode);
    const acc = requireAcc(nd);
    acc.buf = pf.buf;
    acc.bytes = pf.buf.byteLength;
    addChildLink(parentOf(pf.abs), pf.abs.slice(pf.abs.lastIndexOf('/') + 1), nd);
    if (acc.bytes > 0) fireChangeForNode(acc);
  }
  for (const pl of plannedLinks) {
    const nd = volume.createNode(S_IFLNK | 0o777);
    nd.symlink = pl.target;
    requireAcc(nd).bytes = pl.tBytes;
    addChildLink(parentOf(pl.abs), pl.abs.slice(pl.abs.lastIndexOf('/') + 1), nd);
  }
}

self.onmessage = (event: MessageEvent<unknown>) => {
  const request = event.data;
  if (!record(request) || typeof request.id !== 'number' || typeof request.op !== 'string') return;
  try {
    let value: unknown;
    if (request.op === 'ready') {
      installResourcePolicy(requireResourcePolicy(request.resources));
      ensureDefaultTmpDir(volume);
      if (request.pidCounter instanceof SharedArrayBuffer && request.pidCounter.byteLength === 4) {
        pidCounter = new Int32Array(request.pidCounter);
      }
      value = VERSION;
    } else if (request.op === 'hostWatch' && request.port instanceof MessagePort)
      hostWatch(request.token, request.path, request.recursive, request.port);
    else if (request.op === 'hostUnwatch' && typeof request.token === 'string')
      hostWatchers.get(request.token)?.();
    else if (request.op === 'snapshot') value = snapshot();
    else if (request.op === 'restore') restore(request.snapshot);
    else if (
      request.op === 'stdin' &&
      typeof request.pid === 'number' &&
      Number.isSafeInteger(request.pid) &&
      request.pid > 0 &&
      (request.bytes === null || request.bytes instanceof Uint8Array)
    )
      value = inputCall(
        request.pid,
        'stdin.write',
        [request.bytes, request.backpressure === true],
        true,
      );
    else if (request.op === 'resources')
      value = {
        processes: processes.size,
        descriptors: volume.openFiles,
        listeners:
          listeners.size +
          hostWatchers.size +
          Array.from(processes.values()).reduce((count, proc) => count + proc.watchers.size, 0),
      };
    else if (
      request.op === 'attach' &&
      typeof request.pid === 'number' &&
      request.shared instanceof SharedArrayBuffer &&
      request.port instanceof MessagePort
    )
      value = attach(
        request.pid,
        request.shared,
        request.port,
        request.stdinPipe,
        request.stdinParent,
        request.descriptorParent,
        request.stdio,
        request.terminal,
        request.flow,
        request.sabRequests,
        request.fsEpoch,
      );
    else if (request.op === 'remove' && typeof request.pid === 'number') removeProcess(request.pid);
    else if (request.op === 'mount' && record(request.files)) executeAtomicMount(request.files);
    else if (request.op === 'installCommit') executeInstallCommit(request);
    else if (
      request.op === 'fs' &&
      typeof request.method === 'string' &&
      Array.isArray(request.args)
    )
      value = filesystem(0, request.method, request.args);
    else if (request.op === 'lookup' && typeof request.port === 'number')
      value = listeners.get(request.port);
    else throw fault('EINVAL', 'Invalid kernel request');
    self.postMessage({ id: request.id, ok: true, value });
  } catch (error) {
    if (
      (request.op === 'attach' || request.op === 'hostWatch') &&
      request.port instanceof MessagePort
    )
      request.port.close();
    self.postMessage({ id: request.id, ok: false, error: errorRecord(error) });
  }
};
