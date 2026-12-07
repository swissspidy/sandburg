/**
 * node:fs over the runtime's Vfs: sync, callback and promise APIs, Stats and
 * Dirent, file descriptors, streams and (event-based) watchers.
 */
import { Buffer } from 'buffer';
import { EventEmitter } from 'events';
import { Readable, Writable } from 'readable-stream';
import { FsError, norm, type VStat, type Vfs } from '../vfs.ts';
import { bindContext } from '../async-context.ts';
import { realpath } from '../links.ts';
import { onLaterIo, PROMISIFY_CUSTOM, received, socketPaths } from './process.ts';

type PathLike = string | Buffer | URL;
type Encoding = BufferEncoding | null | undefined;
type EncOpt = Encoding | { encoding?: Encoding; flag?: string; withFileTypes?: boolean; recursive?: boolean; force?: boolean; throwIfNoEntry?: boolean; bigint?: boolean };

/** A `..` segment (see abs). */
const DOTDOT = /\/\.\.(\/|$)/;

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFCHR = 0o020000;

/** fs.constants, as Node's on Linux (x64), in its order. */
const constants = {
  UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3,
  UV_DIRENT_FIFO: 4, UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7, S_IFMT: 61440, S_IFREG: 32768, S_IFDIR: 16384, S_IFCHR: 8192, S_IFBLK: 24576,
  S_IFIFO: 4096, S_IFLNK: 40960, S_IFSOCK: 49152, O_CREAT: 64, O_EXCL: 128, UV_FS_O_FILEMAP: 0, UV_FS_O_TEMPORARY: 0, UV_FS_O_SHORT_LIVED: 0, UV_FS_O_SEQUENTIAL: 0,
  UV_FS_O_RANDOM: 0, O_NOCTTY: 256, O_TRUNC: 512, O_APPEND: 1024, O_DIRECTORY: 65536, O_NOATIME: 262144, O_NOFOLLOW: 131072, O_SYNC: 1052672, O_DSYNC: 4096,
  O_DIRECT: 16384, O_NONBLOCK: 2048, S_IRWXU: 448, S_IRUSR: 256, S_IWUSR: 128, S_IXUSR: 64, S_IRWXG: 56, S_IRGRP: 32, S_IWGRP: 16, S_IXGRP: 8, S_IRWXO: 7, S_IROTH: 4,
  S_IWOTH: 2, S_IXOTH: 1, F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, UV_FS_COPYFILE_EXCL: 1, COPYFILE_EXCL: 1, UV_FS_COPYFILE_FICLONE: 2, COPYFILE_FICLONE: 2,
  UV_FS_COPYFILE_FICLONE_FORCE: 4, COPYFILE_FICLONE_FORCE: 4,
};

/** open(2)'s flags for each flag string, as Node maps them (the synchronous ones, 'rs+' and 'as', as the others). */
const OPEN_FLAGS: Record<string, number> = (() => {
  const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_APPEND } = constants;
  const w = O_TRUNC | O_CREAT;
  const a = O_APPEND | O_CREAT;
  return {
    r: O_RDONLY, rs: O_RDONLY, sr: O_RDONLY, 'r+': O_RDWR, 'rs+': O_RDWR, 'sr+': O_RDWR,
    w: w | O_WRONLY, wx: w | O_WRONLY | O_EXCL, xw: w | O_WRONLY | O_EXCL, 'w+': w | O_RDWR, 'wx+': w | O_RDWR | O_EXCL, 'xw+': w | O_RDWR | O_EXCL,
    a: a | O_WRONLY, ax: a | O_WRONLY | O_EXCL, xa: a | O_WRONLY | O_EXCL, as: a | O_WRONLY, sa: a | O_WRONLY,
    'a+': a | O_RDWR, 'ax+': a | O_RDWR | O_EXCL, 'xa+': a | O_RDWR | O_EXCL, 'as+': a | O_RDWR, 'sa+': a | O_RDWR,
  };
})();
function openFlags(flags: string | number | null | undefined): number {
  if (typeof flags === 'number') return flags;
  if (!Object.hasOwn(OPEN_FLAGS, flags ?? 'r')) throw Object.assign(new TypeError(`The argument 'flags' is invalid. Received '${flags}'`), { code: 'ERR_INVALID_ARG_VALUE' });
  return OPEN_FLAGS[flags ?? 'r'];
}

export class Stats {
  dev = 1; ino: number; mode: number; nlink = 1; uid = 0; gid = 0; rdev = 0; size: number; blksize = 4096; blocks: number;
  atimeMs: number; mtimeMs: number; ctimeMs: number; birthtimeMs: number;
  atime: Date; mtime: Date; ctime: Date; birthtime: Date;
  /** 'char': a standard descriptor (fstat of 0, 1 or 2), a character device as a terminal is. */
  private kind: VStat['kind'] | 'char';
  constructor(s: Omit<VStat, 'kind'> & { kind: VStat['kind'] | 'char' }) {
    this.kind = s.kind;
    this.ino = s.ino;
    this.size = s.size;
    this.blocks = Math.ceil(s.size / 512);
    this.mode = s.kind === 'char' ? S_IFCHR | 0o620 : s.kind === 'dir' ? S_IFDIR | 0o755 : S_IFREG | 0o644;
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = s.mtimeMs;
    this.atime = this.mtime = this.ctime = this.birthtime = new Date(s.mtimeMs);
  }
  isFile() { return this.kind === 'file'; }
  isDirectory() { return this.kind === 'dir'; }
  isSymbolicLink() { return false; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return this.kind === 'char'; }
  isFIFO() { return false; }
  isSocket() { return false; }
}

/** fs.BigIntStats ({ bigint: true }): the same stats as BigInts, plus nanosecond times. WASI asks for these. */
export class BigIntStats {
  dev: bigint; ino: bigint; mode: bigint; nlink: bigint; uid: bigint; gid: bigint; rdev: bigint; size: bigint; blksize: bigint; blocks: bigint;
  atimeMs: bigint; mtimeMs: bigint; ctimeMs: bigint; birthtimeMs: bigint;
  atimeNs: bigint; mtimeNs: bigint; ctimeNs: bigint; birthtimeNs: bigint;
  atime: Date; mtime: Date; ctime: Date; birthtime: Date;
  private stats: Stats;
  constructor(s: Stats) {
    this.stats = s;
    const b = (n: number) => BigInt(Math.trunc(n));
    this.dev = b(s.dev); this.ino = b(s.ino); this.mode = b(s.mode); this.nlink = b(s.nlink); this.uid = b(s.uid); this.gid = b(s.gid);
    this.rdev = b(s.rdev); this.size = b(s.size); this.blksize = b(s.blksize); this.blocks = b(s.blocks);
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = b(s.mtimeMs);
    this.atimeNs = this.mtimeNs = this.ctimeNs = this.birthtimeNs = b(s.mtimeMs) * 1_000_000n;
    this.atime = s.atime; this.mtime = s.mtime; this.ctime = s.ctime; this.birthtime = s.birthtime;
  }
  isFile() { return this.stats.isFile(); }
  isDirectory() { return this.stats.isDirectory(); }
  isSymbolicLink() { return false; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return this.stats.isCharacterDevice(); }
  isFIFO() { return false; }
  isSocket() { return false; }
}

/** A glob pattern as a regular expression: `**`, `*`, `?`, `[...]` and `{a,b}`. */
function globToRegExp(pattern: string): RegExp {
  const convert = (p: string): string => {
    let out = '';
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === '*' && p[i + 1] === '*') {
        i++;
        if (p[i + 1] === '/') {
          i++;
          out += '(?:[^/]*(?:/|$))*';
        } else out += '.*';
      } else if (c === '*') out += '[^/]*';
      else if (c === '?') out += '[^/]';
      else if (c === '[') {
        const end = p.indexOf(']', i + 1);
        if (end < 0) out += '\\[';
        else {
          out += `[${p.slice(i + 1, end).replace(/^!/, '^')}]`;
          i = end;
        }
      } else if (c === '{') {
        let depth = 1;
        let j = i + 1;
        for (; j < p.length && depth; j++) depth += p[j] === '{' ? 1 : p[j] === '}' ? -1 : 0;
        if (depth !== 0) {
          out += '\\{';
          continue;
        }
        const inner = p.slice(i + 1, j - 1);
        const parts: string[] = [];
        let level = 0;
        let start = 0;
        for (let k = 0; k < inner.length; k++) {
          if (inner[k] === '{') level++;
          else if (inner[k] === '}') level--;
          else if (inner[k] === ',' && level === 0) {
            parts.push(inner.slice(start, k));
            start = k + 1;
          }
        }
        parts.push(inner.slice(start));
        out += `(?:${parts.map(convert).join('|')})`;
        i = j - 1;
      } else out += c.replace(/[.+^$()|\\\]]/g, '\\$&');
    }
    return out;
  };
  return new RegExp(`^${convert(pattern.replace(/^\.\//, ''))}$`);
}

export class Dirent {
  name: string;
  parentPath: string;
  path: string;
  private kind: VStat['kind'];
  constructor(name: string, dir: string, kind: VStat['kind']) {
    this.name = name;
    this.parentPath = this.path = dir;
    this.kind = kind;
  }
  isFile() { return this.kind === 'file'; }
  isDirectory() { return this.kind === 'dir'; }
  isSymbolicLink() { return false; }
  isBlockDevice() { return false; }
  isCharacterDevice() { return false; }
  isFIFO() { return false; }
  isSocket() { return false; }
}

/**
 * `write` is where the process's output goes: what is written to descriptors 1 and 2 (pino's default
 * destination writes to fd 1) goes there, not through process.stdout, as in Node.
 */
export function createFs(vfs: Vfs, cwd: () => string, write?: (stream: 'stdout' | 'stderr', text: string) => void, stdin: () => Uint8Array | undefined = () => undefined) {
  /** How far descriptor 0 has been read: what stdin holds, read once, as a pipe is. */
  let stdinRead = 0;
  const stdinLeft = () => (stdin() ?? new Uint8Array()).subarray(stdinRead);
  /** A path as text, as given (a Buffer's or file URL's decoded), before abs resolves it. */
  const text = (p: PathLike): string => {
    const s = typeof p === 'string' ? p : p instanceof URL ? decodeURIComponent(p.pathname) : Buffer.isBuffer(p) ? p.toString() : String(p);
    return s.startsWith('file://') ? decodeURIComponent(new URL(s).pathname) : s;
  };
  /**
   * A path as an absolute, normal one; `syscall` names the call in its error, as Node's does. With
   * `made` (a recursive mkdir), a missing directory a `..` walks through is made, as mkdir -p makes
   * each part in turn; the first made goes in `made`.
   */
  const abs = (p: PathLike, syscall = 'open', made?: string[]): string => {
    const s = text(p);
    // An empty path is no file (not the working directory).
    if (!s) throw new FsError('ENOENT', syscall, s);
    const full = s.startsWith('/') ? s : `${cwd()}/${s}`;
    const path = norm(full);
    // As the kernel walks a path: a `..` after a missing directory or a file, and a trailing slash after a file, fail.
    if (DOTDOT.test(full)) {
      const parts = full.split('/');
      for (let i = 1; i < parts.length; i++) {
        if (parts[i] !== '..') continue;
        const dir = norm(parts.slice(0, i).join('/') || '/');
        const kind = vfs.kind(dir);
        if (!kind && made) {
          const first = vfs.mkdir(dir, true);
          if (first && !made.length) made.push(first);
        } else if (kind !== 'dir') throw new FsError(kind ? 'ENOTDIR' : 'ENOENT', syscall, path);
      }
    }
    if (full.length > 1 && full.endsWith('/') && vfs.kind(path) === 'file') throw new FsError('ENOTDIR', syscall, path);
    return path;
  };
  /** A file made at a path with a trailing slash: EISDIR, as open(2) with O_CREAT has it (not a file without the slash). */
  const noSlashedFile = (p: PathLike, path: string) => {
    const s = text(p);
    if (s.length > 1 && s.endsWith('/') && !vfs.exists(path)) throw new FsError('EISDIR', 'open', path);
  };
  const enc = (o: EncOpt): Encoding => (typeof o === 'string' || o === null ? o : o?.encoding);
  const toBytes = (data: unknown, e?: Encoding): Uint8Array => {
    if (typeof data === 'string') return Buffer.from(data, e ?? 'utf8');
    if (data instanceof Uint8Array) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return Buffer.from(String(data));
  };

  // --- sync API -------------------------------------------------------------
  function statSync(p: PathLike, o?: { throwIfNoEntry?: boolean; bigint?: boolean }): Stats | BigIntStats | undefined {
    try {
      const s = new Stats(vfs.stat(abs(p, 'stat')));
      return o?.bigint ? new BigIntStats(s) : s;
    } catch (e) {
      if (o?.throwIfNoEntry === false && (e as FsError).code === 'ENOENT') return undefined;
      throw e;
    }
  }
  /** A Buffer of what was read: a copy, unless the bytes are the reader's own (Vfs.readOwn). */
  const ownBuffer = ({ data, own }: { data: Uint8Array; own: boolean }): Buffer => (own ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : Buffer.from(data));
  const joinChild = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);
  const fdOf = (p: PathLike | number | FileHandle): number | null => (typeof p === 'number' ? p : p instanceof FileHandle ? p.fd : null);
  function readFileSync(p: PathLike | number | FileHandle, o?: EncOpt): string | Buffer {
    // Standard input: what is left of it, then it is at its end.
    const e = enc(o);
    const fd = fdOf(p);
    if (fd === null && e) {
      const raw = vfs.read(abs(p as PathLike));
      return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString(e);
    }
    const buf = fd === 0 ? Buffer.from(stdinLeft()) : fd !== null ? readRest(fd) : ownBuffer(vfs.readOwn(abs(p as PathLike)));
    if (fd === 0) stdinRead += buf.length;
    return e ? buf.toString(e) : buf;
  }
  function writeFileSync(p: PathLike | number | FileHandle, data: unknown, o?: EncOpt): void {
    const flag = typeof o === 'object' && o ? o.flag : undefined;
    const f = openFlags(flag ?? 'w');
    const bytes = toBytes(data, enc(o));
    // To a descriptor, the flag is not used: the bytes go where the descriptor is (or to the end, opened for appending).
    const fd = fdOf(p);
    if (fd !== null) return void writeSync(fd, bytes);
    // As open(2) with the flag, then a write from the start: 'wx' fails on a file that exists, 'r+' on one that does not, and keeps what is past the new bytes.
    const path = abs(p as PathLike);
    if (f & constants.O_CREAT && f & constants.O_EXCL && vfs.exists(path)) throw new FsError('EEXIST', 'open', path);
    if (!(f & constants.O_CREAT)) vfs.stat(path, 'open');
    noSlashedFile(p as PathLike, path);
    if (f & constants.O_APPEND) vfs.write(path, bytes, true);
    else if (f & constants.O_TRUNC || !vfs.exists(path)) vfs.write(path, bytes);
    else vfs.writeAt(path, bytes, 0);
  }
  function readdirSync(p: PathLike, o?: EncOpt): (string | Dirent)[] {
    const dir = abs(p, 'scandir');
    const recursive = typeof o === 'object' && o?.recursive;
    const names = recursive ? walk(dir, '', []) : vfs.readdir(dir);
    if (typeof o === 'object' && o?.withFileTypes) {
      return names.map((n) => {
        const full = joinChild(dir, n);
        const slash = n.lastIndexOf('/');
        return new Dirent(slash >= 0 ? n.slice(slash + 1) : n, slash >= 0 ? joinChild(dir, n.slice(0, slash)) : dir, vfs.stat(full).kind);
      });
    }
    return names;
  }
  /** A directory's entries and those below, into `out` (not spread from each level: a large tree's would overflow the stack). */
  function walk(dir: string, prefix: string, out: string[]): string[] {
    for (const n of vfs.readdir(dir)) {
      const rel = prefix ? `${prefix}/${n}` : n;
      const full = joinChild(dir, n);
      out.push(rel);
      if (vfs.stat(full).kind === 'dir') walk(full, rel, out);
    }
    return out;
  }
  function rmSync(p: PathLike, o?: { recursive?: boolean; force?: boolean }): void {
    let path: string;
    try {
      path = abs(p, 'rm');
    } catch (e) {
      // A `..` after a missing directory is a missing path too: force ignores it.
      if (o?.force && (e as FsError).code === 'ENOENT') return;
      throw e;
    }
    if (!vfs.exists(path)) {
      if (o?.force) return;
      throw new FsError('ENOENT', 'rm', path);
    }
    if (vfs.stat(path).kind === 'dir') {
      if (!o?.recursive) throw new FsError('EISDIR', 'rm', path);
      vfs.rmdir(path, true);
    } else vfs.unlink(path);
  }
  function copyFileSync(from: PathLike, to: PathLike, mode = 0): void {
    if (mode & constants.COPYFILE_EXCL && vfs.exists(abs(to, 'copyfile'))) throw new FsError('EEXIST', 'copyfile', abs(to));
    vfs.write(abs(to, 'copyfile'), new Uint8Array(vfs.read(abs(from, 'copyfile'))));
  }

  // --- cp, as Node's: its checks, filter, force and errorOnExist -------------------------------
  type CpOpts = { recursive?: boolean; force?: boolean; errorOnExist?: boolean; mode?: number; filter?: (src: string, dest: string) => boolean | Promise<boolean> };
  const cpError = (code: string, message: string) => Object.assign(new Error(message), { code });
  /** What a path is shown as in cp's errors and given to its filter: as it was given. */
  const cpShown = (p: PathLike) => (typeof p === 'string' ? p : abs(p, 'cp'));
  /**
   * Copies one entry (its filter has passed): a file, or a directory made (or there already), whose
   * entries are returned to be copied in turn.
   */
  function cpEntry(src: string, dest: string, shownSrc: string, shownDest: string, o: CpOpts): string[] {
    const from = vfs.stat(src, 'lstat').kind;
    const to = vfs.kind(dest);
    if (src === dest) throw cpError('ERR_FS_CP_EINVAL', `src and dest cannot be the same ${shownDest}`);
    if (from === 'dir' && to === 'file') throw cpError('ERR_FS_CP_DIR_TO_NON_DIR', `Cannot overwrite non-directory ${shownDest} with directory ${shownSrc}`);
    if (from === 'file' && to === 'dir') throw cpError('ERR_FS_CP_NON_DIR_TO_DIR', `Cannot overwrite directory ${shownDest} with non-directory ${shownSrc}`);
    if (from === 'dir' && (src === '/' ? dest !== '/' : dest.startsWith(`${src}/`))) throw cpError('ERR_FS_CP_EINVAL', `Cannot copy ${shownSrc} to a subdirectory of self ${shownDest}`);
    if (from === 'dir' && !o.recursive) throw cpError('ERR_FS_EISDIR', `Recursive option not enabled, cannot copy a directory: ${shownSrc}`);
    if (from === 'dir') {
      if (!to) vfs.mkdir(dest, true);
      return vfs.readdir(src);
    }
    // An existing file is copied over unless force is false; then it is kept, or with errorOnExist an error.
    if (to && o.force === false) {
      if (!o.errorOnExist) return [];
      throw Object.assign(new Error(`Target already exists: cp returned EEXIST (${shownDest} already exists) ${shownDest}`), { name: 'SystemError', code: 'ERR_FS_CP_EEXIST', errno: 17, syscall: 'cp', path: shownDest });
    }
    vfs.mkdir(dest.slice(0, dest.lastIndexOf('/')) || '/', true);
    // Forced, the file there is replaced (Node removes it first), so COPYFILE_EXCL does not refuse it.
    copyFileSync(src, dest, to && o.mode ? o.mode & ~constants.COPYFILE_EXCL : o.mode);
    return [];
  }
  function cpSync(from: PathLike, to: PathLike, o: CpOpts = {}): void {
    const copy = (src: string, dest: string, shownSrc: string, shownDest: string) => {
      const keep = o.filter?.(shownSrc, shownDest) ?? true;
      if (keep instanceof Promise) {
        throw Object.assign(new TypeError('Expected boolean to be returned from the "filter" function but got an instance of Promise.'), { code: 'ERR_INVALID_RETURN_VALUE' });
      }
      if (!keep) return;
      for (const n of cpEntry(src, dest, shownSrc, shownDest, o)) copy(joinChild(src, n), joinChild(dest, n), joinChild(shownSrc, n), joinChild(shownDest, n));
    };
    copy(abs(from, 'cp'), abs(to, 'cp'), cpShown(from), cpShown(to));
  }
  /** fs.promises.cp: cpSync's copy, with a filter that may return a promise. */
  async function cp(from: PathLike, to: PathLike, o: CpOpts = {}): Promise<void> {
    // The runtime's own awaits do not restore the async context (only user code's are rewritten):
    // the filter is called in the caller's, after each await as before the first.
    const filter = o.filter && bindContext(o.filter);
    const copy = async (src: string, dest: string, shownSrc: string, shownDest: string) => {
      if (filter && !(await filter(shownSrc, shownDest))) return;
      for (const n of cpEntry(src, dest, shownSrc, shownDest, o)) await copy(joinChild(src, n), joinChild(dest, n), joinChild(shownSrc, n), joinChild(shownDest, n));
    };
    await copy(abs(from, 'cp'), abs(to, 'cp'), cpShown(from), cpShown(to));
  }
  /**
   * What chmod, chown and utimes change must be there: a file, a directory, or a socket a server
   * listens on, which has no file here (Nuxt chmods its vite-node socket once it listens).
   */
  function metadataTarget(p: PathLike, syscall: string): void {
    const path = abs(p, syscall);
    if (vfs.exists(path)) return;
    // A socket by where it was bound when its server began to listen (not its path as given: the cwd may have changed since).
    for (const socket of socketPaths.values()) if (socket === path) return;
    throw new FsError('ENOENT', syscall, path);
  }
  function accessSync(p: PathLike): void {
    vfs.stat(abs(p, 'access'), 'access');
  }
  function realpathSync(p: PathLike): string {
    const path = abs(p);
    vfs.stat(path, 'realpath');
    return realpath(path);
  }
  realpathSync.native = realpathSync;
  function mkdtempSync(prefix: string): string {
    const path = abs(`${prefix}${Math.random().toString(36).slice(2, 8)}`);
    vfs.mkdir(path, true);
    return path;
  }

  // --- file descriptors ---------------------------------------------------------
  const fds = new Map<number, { path: string; pos: number; append: boolean }>();
  let nextFd = 20;
  /**
   * The standard descriptors are not files of the Vfs: 1 and 2 are the process's output (each with one
   * decoder: a character's bytes may come in two writes), 0 an input at its end.
   */
  const STDIO: Record<number, 'stdout' | 'stderr' | undefined> = { 1: 'stdout', 2: 'stderr' };
  const stdioDecoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const isStdio = (fd: number) => fd === 0 || fd === 1 || fd === 2;
  const invalidType = (name: string, v: unknown) => Object.assign(new TypeError(`The "${name}" argument must be of type number. Received ${received(v)}`), { code: 'ERR_INVALID_ARG_TYPE' });
  function checkFd(fd: unknown, syscall: string): void {
    if (typeof fd !== 'number') throw invalidType('fd', fd);
    if (!fds.has(fd)) throw Object.assign(new Error(`EBADF: bad file descriptor, ${syscall}`), { errno: -9, code: 'EBADF', syscall });
  }
  function checkMode(mode: unknown): void {
    if (typeof mode === 'string' ? !/^[0-7]+$/.test(mode) : !(Number.isInteger(mode) && (mode as number) >= 0 && (mode as number) <= 0xffffffff)) {
      throw Object.assign(new TypeError(`The argument 'mode' must be a 32-bit unsigned integer or an octal string. Received ${typeof mode === 'string' ? `'${mode}'` : String(mode)}`), { code: 'ERR_INVALID_ARG_VALUE' });
    }
  }
  function checkOwner(id: unknown, name: string): void {
    if (typeof id !== 'number') throw invalidType(name, id);
  }
  /** readFileSync of a descriptor: from its position to the end, which it moves to. */
  function readRest(fd: number): Buffer {
    const f = fds.get(fd);
    if (!f) throw new FsError('EBADF', 'read', String(fd));
    const data = vfs.read(f.path);
    const rest = Buffer.from(data.subarray(Math.min(f.pos, data.length)));
    f.pos += rest.length;
    return rest;
  }
  function fdPath(fd: number): string {
    const f = fds.get(fd);
    if (!f) throw new FsError('EBADF', 'read', String(fd));
    return f.path;
  }
  function openSync(p: PathLike, flags: string | number = 'r'): number {
    const path = abs(p);
    const f = openFlags(flags);
    if (!vfs.exists(path)) {
      if (!(f & constants.O_CREAT)) vfs.stat(path, 'open');
      noSlashedFile(p, path);
      vfs.write(path, new Uint8Array());
    } else if (f & constants.O_CREAT && f & constants.O_EXCL) throw new FsError('EEXIST', 'open', path);
    else if (vfs.stat(path).kind === 'dir') {
      if (f & (constants.O_WRONLY | constants.O_RDWR)) throw new FsError('EISDIR', 'open', path);
    } else if (f & constants.O_TRUNC) vfs.write(path, new Uint8Array());
    const fd = nextFd++;
    fds.set(fd, { path, pos: 0, append: !!(f & constants.O_APPEND) });
    return fd;
  }
  function closeSync(fd: number): void {
    if (isStdio(fd)) return;
    checkFd(fd, 'close');
    fds.delete(fd);
  }
  type ReadOptions = { offset?: number; length?: number; position?: number | bigint | null };
  /** readSync(fd, buffer, offset, length, position) or readSync(fd, buffer, { offset, length, position }). */
  function readSync(fd: number, buffer: Uint8Array, offset?: number | ReadOptions | null, length?: number, position?: number | bigint | null): number {
    if (typeof offset === 'object' && offset) ({ offset, length, position } = offset);
    const from = offset ?? 0;
    if (length !== undefined && (length < 0 || from + length > buffer.byteLength)) {
      throw Object.assign(new RangeError(`The value of "length" is out of range. It must be <= ${buffer.byteLength - from}. Received ${length}`), { code: 'ERR_OUT_OF_RANGE' });
    }
    if (fd === 0) {
      const left = stdinLeft();
      const n = Math.min(length ?? buffer.byteLength - from, left.length);
      buffer.set(left.subarray(0, n), from);
      stdinRead += n;
      return n;
    }
    const f = fds.get(fd);
    if (!f) throw new FsError('EBADF', 'read', String(fd));
    const data = vfs.read(f.path);
    // A position of null (or -1) reads from the file position and moves it.
    const at = typeof position === 'bigint' ? Number(position) : typeof position === 'number' && position >= 0 ? position : null;
    const pos = at ?? f.pos;
    const n = Math.max(0, Math.min(length ?? buffer.byteLength - from, data.length - pos));
    buffer.set(data.subarray(pos, pos + n), from);
    if (at === null) f.pos += n;
    return n;
  }
  /** fs.read's and filehandle.read's arguments: (buffer, offset, length, position), (buffer, options), ({ buffer, … }) or none. */
  function readCall(fd: number, args: unknown[]): [number, Uint8Array] {
    const first = args[0];
    if (first && typeof first === 'object' && !ArrayBuffer.isView(first)) {
      const buffer = (first as { buffer?: Uint8Array }).buffer ?? Buffer.alloc(16384);
      return [readSync(fd, buffer, first), buffer];
    }
    const buffer = (first as Uint8Array | undefined) ?? Buffer.alloc(16384);
    return [readSync(fd, buffer, ...(args.slice(1) as [number, number, number | null])), buffer];
  }
  function writeSync(fd: number, data: unknown, ...rest: unknown[]): number {
    const f = fds.get(fd);
    const stdio = write && STDIO[fd];
    if (!f && !stdio) throw new FsError('EBADF', 'write', String(fd));
    let bytes: Uint8Array;
    let rawPosition: unknown;
    if (typeof data === 'string') {
      bytes = Buffer.from(data, (typeof rest[1] === 'string' ? rest[1] : 'utf8') as BufferEncoding);
      rawPosition = rest[0];
    } else {
      const b = data instanceof Uint8Array ? data : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : toBytes(data);
      let offset = 0;
      let length = b.length;
      if (typeof rest[0] === 'object' && rest[0] !== null) {
        const opts = rest[0] as ReadOptions;
        offset = opts.offset ?? 0;
        length = opts.length ?? b.length - offset;
        rawPosition = opts.position;
      } else {
        offset = typeof rest[0] === 'number' ? rest[0] : 0;
        length = typeof rest[1] === 'number' ? rest[1] : b.length - offset;
        rawPosition = rest[2];
      }
      bytes = b.subarray(offset, offset + length);
    }
    // writeSync(fd, data, offset, length, position): null/-1/undefined writes at file position and advances it.
    const at = typeof rawPosition === 'bigint' ? (rawPosition >= 0n ? Number(rawPosition) : null) : typeof rawPosition === 'number' && rawPosition >= 0 ? rawPosition : null;
    if (!f) write!(stdio!, stdioDecoders[stdio!].decode(bytes, { stream: true }));
    else if (f.append) vfs.writeAt(f.path, bytes, 'end');
    else if (at !== null) vfs.writeAt(f.path, bytes, at);
    else {
      vfs.writeAt(f.path, bytes, f.pos);
      f.pos += bytes.length;
    }
    return bytes.length;
  }
  function writevSync(fd: number, buffers: Uint8Array[], position?: number | null): number {
    let total = 0;
    for (const b of buffers) total += writeSync(fd, b, 0, b.length, position === null || position === undefined ? undefined : position + total);
    return total;
  }
  function readvSync(fd: number, buffers: Uint8Array[], position?: number | null): number {
    let total = 0;
    for (const b of buffers) {
      const n = readSync(fd, b, 0, b.length, position === null || position === undefined ? null : position + total);
      total += n;
      if (n < b.length) break;
    }
    return total;
  }
  function fstatSync(fd: number, o?: { bigint?: boolean }): Stats {
    const s = new Stats(isStdio(fd) ? { kind: 'char', size: 0, mtimeMs: Date.now(), ino: fd + 1 } : vfs.stat(fdPath(fd)));
    return (o?.bigint ? new BigIntStats(s) : s) as Stats;
  }
  /** A file cut to `len` bytes, or grown to it with zeros. */
  function truncate(path: string, len: number): void {
    const out = new Uint8Array(Math.max(0, len));
    out.set(vfs.read(path).subarray(0, out.length));
    vfs.write(path, out);
  }
  function ftruncateSync(fd: number, len = 0): void {
    truncate(fdPath(fd), len);
  }

  const sync = {
    existsSync: (p: PathLike) => {
      try {
        return vfs.exists(abs(p));
      } catch {
        return false;
      }
    },
    statSync,
    lstatSync: statSync,
    readFileSync,
    writeFileSync,
    appendFileSync: (p: PathLike | number, data: unknown, o?: EncOpt) => {
      if (typeof p === 'number') return void writeSync(p, toBytes(data, enc(o)));
      const path = abs(p);
      noSlashedFile(p, path);
      vfs.write(path, toBytes(data, enc(o)), true);
    },
    readdirSync,
    mkdirSync: (p: PathLike, o?: { recursive?: boolean } | number) => {
      const recursive = typeof o === 'object' && !!o?.recursive;
      const made: string[] = [];
      const first = vfs.mkdir(abs(p, 'mkdir', recursive ? made : undefined), recursive);
      return made[0] ?? first;
    },
    rmdirSync: (p: PathLike, o?: { recursive?: boolean }) => vfs.rmdir(abs(p, 'rmdir'), !!o?.recursive),
    rmSync,
    unlinkSync: (p: PathLike) => vfs.unlink(abs(p, 'unlink')),
    renameSync: (a: PathLike, b: PathLike) => {
      const from = abs(a, 'rename');
      const to = abs(b, 'rename');
      vfs.rename(from, to);
      // An open descriptor follows its file, as an inode does: writes after go to where it is now.
      for (const f of fds.values()) {
        if (f.path === from || f.path.startsWith(`${from}/`)) f.path = to + f.path.slice(from.length);
      }
    },
    copyFileSync,
    cpSync,
    accessSync,
    realpathSync,
    mkdtempSync,
    openSync,
    closeSync,
    readSync,
    writeSync,
    fstatSync,
    ftruncateSync,
    writevSync,
    readvSync,
    truncateSync: (p: PathLike, len = 0) => truncate(abs(p), len),
    fsyncSync: () => {},
    fdatasyncSync: () => {},
    // Modes, owners and times are not kept: these check their arguments and that the file is there, as Node's.
    chmodSync: (p: PathLike) => metadataTarget(p, 'chmod'),
    chownSync: (p: PathLike) => metadataTarget(p, 'chown'),
    fchmodSync: (fd: number, mode: number | string) => {
      checkFd(fd, 'fchmod');
      checkMode(mode);
    },
    fchownSync: (fd: number, uid: number, gid: number) => {
      checkOwner(uid, 'uid');
      checkOwner(gid, 'gid');
      checkFd(fd, 'fchown');
    },
    lchownSync: (p: PathLike, uid: number, gid: number) => {
      checkOwner(uid, 'uid');
      checkOwner(gid, 'gid');
      if (!vfs.exists(abs(p))) throw new FsError('ENOENT', 'lchown', abs(p));
    },
    utimesSync: (p: PathLike) => metadataTarget(p, 'utime'),
    futimesSync: () => {},
    lutimesSync: (p: PathLike) => metadataTarget(p, 'lutime'),
    symlinkSync: (_t: PathLike, p: PathLike) => {
      throw new FsError('EINVAL', 'symlink', abs(p));
    },
    readlinkSync: (p: PathLike) => {
      throw new FsError('EINVAL', 'readlink', abs(p));
    },
    linkSync: (a: PathLike, b: PathLike) => copyFileSync(a, b),
    opendirSync: (p: PathLike) => {
      const entries = readdirSync(p, { withFileTypes: true }) as Dirent[];
      return {
        path: abs(p),
        readSync: () => entries.shift() ?? null,
        read: (cb?: (err: null, d: Dirent | null) => void) => {
          const next = entries.shift() ?? null;
          if (typeof cb === 'function') {
            const bound = bindContext(cb as never) as (err: null, d: Dirent | null) => void;
            later(() => bound(null, next));
            return;
          }
          return Promise.resolve(next);
        },
        closeSync: () => {},
        close: (cb?: (err: null) => void) => {
          if (typeof cb === 'function') {
            const bound = bindContext(cb as never) as (err: null) => void;
            later(() => bound(null));
            return;
          }
          return Promise.resolve();
        },
        async *[Symbol.asyncIterator]() {
          while (entries.length) yield entries.shift()!;
        },
      };
    },
    statfsSync: () => ({ type: 0, bsize: 4096, blocks: 1e6, bfree: 1e6, bavail: 1e6, files: 1e6, ffree: 1e6 }),
  };

  // --- callback and promise APIs, derived from the sync ones ---------------------
  // As in Node: the callback runs as an I/O callback of the loop's next iteration (after the
  // immediates queued with the call; not a timer, which browsers clamp to 4 ms when nested: webpack's
  // resolver makes thousands of fs calls in a chain), and an error has no JavaScript stack frames
  // (capturing them was a quarter second of a next dev start).
  const later = (fn: () => void) => onLaterIo(fn);
  const withoutStack = <T,>(op: () => T): T => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      return op();
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
  const callbackified: Record<string, (...args: unknown[]) => void> = {};
  const promisified: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const [name, fn] of Object.entries(sync)) {
    if (name === 'existsSync' || !name.endsWith('Sync')) continue;
    const base = name.slice(0, -4);
    callbackified[base] = (...args: unknown[]) => {
      const cb = typeof args.at(-1) === 'function' ? (bindContext(args.pop() as never) as (e: unknown, v?: unknown) => void) : () => {};
      let result: unknown;
      let error: unknown = null;
      try {
        result = withoutStack(() => (fn as (...a: unknown[]) => unknown)(...args));
      } catch (e) {
        error = e;
      }
      later(() => (error ? cb(error) : cb(null, result)));
    };
    // fs/promises has no fd functions (a FileHandle's methods are those).
    if (base !== 'fchmod' && base !== 'fchown') promisified[base] = async (...args: unknown[]) => withoutStack(() => (fn as (...a: unknown[]) => unknown)(...args));
  }
  promisified.cp = cp as never;
  callbackified.cp = (from, to, ...args) => {
    const done = (typeof args.at(-1) === 'function' ? bindContext(args.pop() as never) : () => {}) as (e: unknown) => void;
    cp(from as PathLike, to as PathLike, args[0] as CpOpts | undefined).then(
      () => later(() => done(null)),
      (e) => later(() => done(e)),
    );
  };
  // fs-extra looks for it when it loads, and warns without.
  Object.assign(callbackified.realpath, { native: callbackified.realpath });
  // fs.read/fs.write callbacks take (err, bytes, buffer): the buffer read into, or the data written
  callbackified.read = (fd, ...args) => {
    const done = (typeof args.at(-1) === 'function' ? bindContext(args.pop() as never) : () => {}) as (e: unknown, n?: number, b?: unknown) => void;
    try {
      const [n, buffer] = withoutStack(() => readCall(fd as number, args));
      later(() => done(null, n, buffer));
    } catch (e) {
      later(() => done(e));
    }
  };
  callbackified.write = (fd, data, ...args) => {
    const done = (typeof args.at(-1) === 'function' ? bindContext(args.pop() as never) : () => {}) as (e: unknown, n?: number, b?: unknown) => void;
    try {
      const n = withoutStack(() => writeSync(fd as number, data, ...args));
      later(() => done(null, n, data));
    } catch (e) {
      later(() => done(e));
    }
  };
  callbackified.readv = (fd, buffers, ...args) => {
    const done = (typeof args.at(-1) === 'function' ? bindContext(args.pop() as never) : () => {}) as (e: unknown, n?: number, b?: unknown) => void;
    try {
      const n = withoutStack(() => readvSync(fd as number, buffers as Uint8Array[], args[0] as number | null | undefined));
      later(() => done(null, n, buffers));
    } catch (e) {
      later(() => done(e));
    }
  };
  callbackified.writev = (fd, buffers, ...args) => {
    const done = (typeof args.at(-1) === 'function' ? bindContext(args.pop() as never) : () => {}) as (e: unknown, n?: number, b?: unknown) => void;
    try {
      const n = withoutStack(() => writevSync(fd as number, buffers as Uint8Array[], args[0] as number | null | undefined));
      later(() => done(null, n, buffers));
    } catch (e) {
      later(() => done(e));
    }
  };
  const exists = (p: PathLike, cb: (b: boolean) => void) => later(() => cb(sync.existsSync(p)));
  // Its callback takes no error: util.promisify(fs.exists) resolves the boolean, as Node's.
  Object.defineProperty(exists, PROMISIFY_CUSTOM, { value: (p: PathLike) => new Promise<boolean>((resolve) => exists(p, resolve)) });

  class FileHandle {
    fd: number;
    constructor(fd: number) {
      this.fd = fd;
    }
    async readFile(o?: EncOpt) { return readFileSync(this.fd, o); }
    async writeFile(d: unknown, o?: EncOpt) { writeFileSync(this.fd, d, o); }
    async read(...args: unknown[]) {
      const [bytesRead, buffer] = readCall(this.fd, args);
      return { bytesRead, buffer };
    }
    async write(data: unknown, ...rest: unknown[]) { return { bytesWritten: writeSync(this.fd, data, ...rest), buffer: data }; }
    async stat(o?: { bigint?: boolean }) { return fstatSync(this.fd, o); }
    async truncate(len?: number) { ftruncateSync(this.fd, len); }
    async sync() {}
    // A closed handle's fd is -1, as Node's: disposing of it then does nothing.
    async close() {
      // Closed already (or being closed): nothing to do, as Node's.
      if (this.fd === -1) return;
      closeSync(this.fd);
      this.fd = -1;
    }
    async [Symbol.asyncDispose]() {
      if (this.fd !== -1) await this.close();
    }
  }
  promisified.open = async (p, flags) => new FileHandle(openSync(p as PathLike, flags as string));
  promisified.exists = async (p) => sync.existsSync(p as PathLike);

  // --- streams and watchers --------------------------------------------------------
  /**
   * fs.ReadStream / fs.WriteStream. send and others check `instanceof`, and older
   * code (graceful-fs, webpack's cache) calls them without `new` or via
   * `.apply(this)`, so these are function constructors, as in Node.
   */
  type ReadOpts = EncOpt & { flags?: string; start?: number; end?: number; highWaterMark?: number; autoClose?: boolean };
  type WriteOpts = EncOpt & { flags?: string; fd?: number | null; autoClose?: boolean };
  interface ReadStream extends InstanceType<typeof Readable> {
    path: string;
    fd: number | null;
    bytesRead: number;
    pending: boolean;
    autoClose?: boolean;
    _forceClose?: boolean;
    _resolvedPath: string;
    _data: Uint8Array | null;
    _pos: number;
    _end?: number;
    close(cb?: () => void): void;
  }
  interface WriteStream extends InstanceType<typeof Writable> {
    path: string | null;
    fd: number | null;
    bytesWritten: number;
    pending: boolean;
    autoClose?: boolean;
    _forceClose?: boolean;
    close(cb?: () => void): void;
  }
  /**
   * A stream's file is opened as it is made, and read or written at once (webpack renames a pack it
   * wrote as its gzip stream finishes, before the file stream has; this runtime's descriptors are by
   * path), and it says so as Node's do: 'open' with its fd, then 'ready', before any 'data' or
   * 'finish'. A file that cannot be opened ends the stream with that error.
   */
  const openErrors = new WeakMap<object, Error>();
  function opened(stream: ReadStream | WriteStream, open: () => number) {
    stream.fd = null;
    stream.pending = true;
    try {
      stream.fd = open();
    } catch (e) {
      openErrors.set(stream, e as Error);
    }
    queueMicrotask(() => {
      const error = openErrors.get(stream);
      if (error) return void stream.destroy(error);
      if (stream.destroyed) return;
      stream.pending = false;
      stream.emit('open', stream.fd);
      stream.emit('ready');
    });
  }
  function closeFd(this: ReadStream | WriteStream, err: Error | null, cb: (e: Error | null) => void) {
    if (this.fd !== null && (this._forceClose || this.autoClose !== false)) {
      closeSync(this.fd);
      this.fd = null;
    }
    cb(err);
  }
  const ReadStream = function (this: ReadStream | undefined, p: PathLike, o?: ReadOpts): ReadStream {
    if (!(this instanceof ReadStream)) return new (ReadStream as unknown as new (p: PathLike, o?: ReadOpts) => ReadStream)(p, o);
    const opts = (typeof o === 'object' && o ? o : {}) as { flags?: string; start?: number; end?: number; highWaterMark?: number; autoClose?: boolean };
    (Readable as unknown as Function).call(this, { encoding: enc(o) ?? undefined, highWaterMark: opts.highWaterMark });
    if (opts.autoClose === false) this.autoClose = false;
    this.path = typeof p === 'string' ? p : text(p);
    this._resolvedPath = '';
    this.bytesRead = 0;
    this._data = null;
    this._pos = opts.start ?? 0;
    this._end = opts.end;
    opened(this, () => {
      this._resolvedPath = abs(p);
      return openSync(this._resolvedPath, opts.flags ?? 'r');
    });
    return this;
  } as unknown as { new (p: PathLike, o?: ReadOpts): ReadStream; (p: PathLike, o?: ReadOpts): ReadStream; prototype: ReadStream };
  Object.setPrototypeOf(ReadStream.prototype, Readable.prototype);
  Object.setPrototypeOf(ReadStream, Readable);
  ReadStream.prototype._read = function (this: ReadStream, size: number) {
    if (openErrors.has(this)) return;
    try {
      this._data ??= vfs.read(this._resolvedPath);
      const stop = Math.min(this._end === undefined ? this._data.length : this._end + 1, this._pos + size);
      if (this._pos >= stop) return void this.push(null);
      const chunk = Buffer.from(this._data.subarray(this._pos, stop));
      this.bytesRead += chunk.length;
      this._pos = stop;
      this.push(chunk);
    } catch (e) {
      this.destroy(e as Error);
    }
  };
  ReadStream.prototype._destroy = closeFd;
  ReadStream.prototype.close = function (this: ReadStream, cb?: () => void) {
    this._forceClose = true;
    if (this.destroyed && this.fd !== null) {
      closeSync(this.fd);
      this.fd = null;
    } else {
      this.destroy();
    }
    cb?.();
  };

  const WriteStream = function (this: WriteStream | undefined, p: PathLike, o?: WriteOpts): WriteStream {
    if (!(this instanceof WriteStream)) return new (WriteStream as unknown as new (p: PathLike, o?: WriteOpts) => WriteStream)(p, o);
    (Writable as unknown as Function).call(this);
    this.bytesWritten = 0;
    if (typeof o === 'object' && o?.autoClose === false) this.autoClose = false;
    // With `fd` (createWriteStream(null, { fd: 1 })): that descriptor, open already (no 'open'), and no path.
    const fd = typeof o === 'object' && o ? o.fd : undefined;
    if (typeof fd === 'number') {
      this.path = null;
      this.fd = fd;
      this.pending = false;
      return this;
    }
    this.path = text(p);
    opened(this, () => {
      const resolved = abs(p);
      this.path = resolved;
      return openSync(resolved, (typeof o === 'object' && o?.flags) || 'w');
    });
    return this;
  } as unknown as { new (p: PathLike, o?: WriteOpts): WriteStream; (p: PathLike, o?: WriteOpts): WriteStream; prototype: WriteStream };
  Object.setPrototypeOf(WriteStream.prototype, Writable.prototype);
  Object.setPrototypeOf(WriteStream, Writable);
  WriteStream.prototype._write = function (this: WriteStream, chunk: unknown, encoding: BufferEncoding, cb: (e?: Error | null) => void) {
    try {
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk instanceof Uint8Array ? chunk : toBytes(chunk, encoding);
      if (this.fd === null) throw openErrors.get(this) ?? new FsError('EBADF', 'write', String(this.path));
      writeSync(this.fd, bytes);
      this.bytesWritten += bytes.length;
      cb();
    } catch (e) {
      cb(e as Error);
    }
  };
  WriteStream.prototype._destroy = closeFd;
  WriteStream.prototype.close = function (this: WriteStream, cb?: () => void) {
    this._forceClose = true;
    this.end(() => {
      if (this.fd !== null) {
        closeSync(this.fd);
        this.fd = null;
      }
      cb?.();
    });
  };

  const createReadStream = (p: PathLike, o?: ReadOpts) => new ReadStream(p, o);
  const createWriteStream = (p: PathLike | null, o?: WriteOpts) => new WriteStream(p as PathLike, o);
  /**
   * fs.watch, as inotify reports changes: to the path, to the entries of the directory it is, and with
   * `recursive` to all below it. They are told after the call that made them, as I/O callbacks (a
   * listener that throws or writes does so outside the write): one per write, as Node has them (a
   * file written whole is one 'change', not one per 64 KB of it).
   */
  function watch(p: PathLike, o?: unknown, listener?: (event: string, filename: string) => void) {
    const cb = typeof o === 'function' ? (o as typeof listener) : listener;
    const recursive = !!(o as { recursive?: boolean } | null | undefined)?.recursive;
    const root = abs(p, 'watch');
    vfs.stat(root, 'watch');
    const w = new EventEmitter() as EventEmitter & { close(): void; ref(): unknown; unref(): unknown };
    let queued: [string, string][] = [];
    let closed = false;
    // Listeners run in the async context fs.watch was called in, as other fs callbacks do.
    const bound = bindContext((() => flush()) as never) as () => void;
    const flush = () => {
      const batch = queued;
      queued = [];
      for (const [event, name] of batch) if (!closed) w.emit('change', event, name);
    };
    const off = vfs.watchPath(root, recursive, (event, changed) => {
      const name = changed === root ? changed.slice(changed.lastIndexOf('/') + 1) : changed.slice(root === '/' ? 1 : root.length + 1);
      if (!queued.length) later(bound);
      queued.push([event, name]);
    });
    if (cb) w.on('change', cb);
    w.close = () => {
      if (closed) return;
      closed = true;
      off();
      queueMicrotask(() => w.emit('close'));
    };
    w.ref = w.unref = () => w;
    return w;
  }
  /** watchFile's listeners by path, each with what stops it (unwatchFile stops one, or all of a path's). */
  const fileWatchers = new Map<string, { cb: (curr: Stats, prev: Stats) => void; off: () => void }[]>();
  /** fs.watchFile: the listener is called after a change, as an I/O callback, once for what changed until then. */
  function watchFile(p: PathLike, o: unknown, listener?: (curr: Stats, prev: Stats) => void) {
    const cb = (typeof o === 'function' ? o : listener) as (curr: Stats, prev: Stats) => void;
    const path = abs(p);
    const now = () => (statSync(path, { throwIfNoEntry: false }) as Stats | undefined) ?? new Stats({ kind: 'file', size: 0, mtimeMs: 0, ino: 0 });
    let prev = now();
    let pending = false;
    let stopped = false;
    const onChange = bindContext((() => {
      pending = false;
      if (stopped) return;
      const curr = now();
      const was = prev;
      prev = curr;
      cb(curr, was);
    }) as never) as () => void;
    const unwatch = vfs.watchPath(path, false, (_e, changed) => {
      if (changed !== path || pending) return;
      pending = true;
      later(onChange);
    });
    const off = () => {
      stopped = true;
      unwatch();
    };
    fileWatchers.set(path, [...(fileWatchers.get(path) ?? []), { cb, off }]);
    return { ref() { return this; }, unref() { return this; } };
  }

  // --- glob (Node 22) ------------------------------------------------------------------
  type GlobOpts = { cwd?: PathLike; exclude?: ((p: string | Dirent) => boolean) | string[]; withFileTypes?: boolean };
  function globSync(pattern: string | string[], o: GlobOpts = {}): (string | Dirent)[] {
    const cwdDir = abs(o.cwd ?? '.');
    const excludes = Array.isArray(o.exclude) ? o.exclude.map(globToRegExp) : [];
    const excluded = (rel: string, d: Dirent) =>
      excludes.some((r) => r.test(rel)) || (typeof o.exclude === 'function' && o.exclude(o.withFileTypes ? d : rel));
    const found = new Map<string, Dirent>();
    for (const rawPat of Array.isArray(pattern) ? pattern : [pattern]) {
      const pat = rawPat.replace(/^\.\//, '');
      const absolute = pat.startsWith('/');
      const segs = pat.split('/');
      let fixed = 0;
      while (fixed < segs.length - 1 && !/[*?[{]/.test(segs[fixed])) fixed++;
      const re = globToRegExp(pat);
      const maxDepth = pat.includes('**') ? Infinity : segs.length - fixed;
      const baseRel = segs.slice(0, fixed).join('/');
      const base = absolute ? norm(baseRel || '/') : baseRel ? norm(`${cwdDir}/${baseRel}`) : cwdDir;
      const walk = (dir: string, rel: string, depth: number) => {
        let entries: Dirent[];
        try {
          entries = readdirSync(dir, { withFileTypes: true }) as Dirent[];
        } catch {
          return;
        }
        for (const d of entries) {
          const childRel = rel ? `${rel}/${d.name}` : d.name;
          const shown = absolute ? `${base === '/' ? '' : base}/${childRel}` : baseRel ? `${baseRel}/${childRel}` : childRel;
          if (excluded(shown, d)) continue;
          if (re.test(shown)) found.set(shown, d);
          if (d.isDirectory() && depth + 1 < maxDepth) walk(joinChild(dir, d.name), childRel, depth + 1);
        }
      };
      walk(base, '', 0);
    }
    return o.withFileTypes ? [...found.values()] : [...found.keys()];
  }
  function glob(pattern: string | string[], o?: GlobOpts | ((e: Error | null, m?: unknown) => void), cb?: (e: Error | null, m?: unknown) => void) {
    const done = (typeof o === 'function' ? o : cb)!;
    const opts = typeof o === 'object' ? o : {};
    try {
      const matches = globSync(pattern, opts);
      later(() => done(null, matches));
    } catch (e) {
      later(() => done(e as Error));
    }
  }
  promisified.glob = ((pattern: string | string[], o?: GlobOpts) => {
    const matches = globSync(pattern, o);
    return (async function* () {
      yield* matches;
    })();
  }) as never;

  // On Linux, Node has no lchmod: fs/promises' rejects (and fs has none).
  promisified.lchmod = async () => {
    throw Object.assign(new Error('The lchmod() method is not implemented'), { code: 'ERR_METHOD_NOT_IMPLEMENTED' });
  };
  const promises = { ...promisified, constants };
  return {
    ...sync,
    ...callbackified,
    globSync,
    glob,
    exists,
    createReadStream,
    createWriteStream,
    ReadStream,
    WriteStream,
    watch,
    watchFile,
    unwatchFile: (p: PathLike, listener?: (curr: Stats, prev: Stats) => void) => {
      const path = abs(p);
      const list = fileWatchers.get(path) ?? [];
      const stopped = list.filter((w) => !listener || w.cb === listener);
      for (const w of stopped) w.off();
      const left = list.filter((w) => !stopped.includes(w));
      if (left.length) fileWatchers.set(path, left);
      else fileWatchers.delete(path);
    },
    promises,
    constants,
    Stats,
    Dirent,
    F_OK: 0,
    R_OK: 4,
    W_OK: 2,
    X_OK: 1,
  };
}
