/**
 * The runtime's file system: an in-memory tree. Project files and everything
 * the app writes live in memory; node_modules files are known from the host's
 * index and fetched on first read (synchronously, which workers allow).
 */

export type NodeKind = 'file' | 'dir';

export interface VStat {
  kind: NodeKind;
  size: number;
  mtimeMs: number;
  ino: number;
}

export class FsError extends Error {
  code: string;
  errno: number;
  syscall: string;
  path: string;
  constructor(code: string, syscall: string, path: string) {
    super(`${code}: ${ERRORS[code] ?? 'error'}, ${syscall} '${path}'`);
    this.code = code;
    this.errno = -(ERRNO[code] ?? 1);
    this.syscall = syscall;
    this.path = path;
  }
}

const ERRORS: Record<string, string> = {
  EFBIG: 'file too large',
  ENOENT: 'no such file or directory',
  EEXIST: 'file already exists',
  ENOTDIR: 'not a directory',
  EISDIR: 'illegal operation on a directory',
  ENOTEMPTY: 'directory not empty',
  EINVAL: 'invalid argument',
  EBADF: 'bad file descriptor',
  EBUSY: 'resource busy or locked',
};
const ERRNO: Record<string, number> = { EFBIG: 27, ENOENT: 2, EEXIST: 17, ENOTDIR: 20, EISDIR: 21, ENOTEMPTY: 39, EINVAL: 22, EBADF: 9, EBUSY: 16 };

interface FileNode {
  data: Uint8Array | null; // null: not fetched yet (remote)
  /** A large remote file's bytes, while someone holds them (see read). */
  weak?: WeakRef<Uint8Array>;
  /** Memory this file owns, with room to grow; `data` is its first `size` bytes (see writeAt). */
  store?: Uint8Array;
  size: number;
  mtimeMs: number;
  ino: number;
}

export type WatchListener = (event: 'rename' | 'change', path: string) => void;

/** A listener of one path (see watchPath): the path's own changes, its entries', and with `recursive` those below. */
interface PathWatcher {
  recursive: boolean;
  listener: WatchListener;
}

/** Remote files this large are held weakly once read (see Vfs.read). */
const KEEP_REMOTE_BELOW = 4 << 20;

/** At most this many project files are recorded as read (see trackReads). */
const READS_MAX = 20_000;

export class Vfs {
  private files = new Map<string, FileNode>();
  /** The project's files read since trackReads, relative to its root (not node_modules). */
  private reads: Set<string> | null = null;
  private readsUnder = '';
  private dirs = new Map<string, Set<string>>([['/', new Set()]]);
  private dirMtimes = new Map<string, number>();
  private inos = 1;
  private watchers = new Set<WatchListener>();
  /** watchPath's listeners by the path they watch, so a change is told only to those of the paths above it. */
  private pathWatchers = new Map<string, Set<PathWatcher>>();
  private fetchRemote: (path: string) => Uint8Array;
  /** Whether fetched bytes were made for that one read alone, so its reader may keep them (see readOwn). */
  private handedOver: (data: Uint8Array) => boolean;
  /** Directories whose files are tracked (see track()), and whether one of them changed since. */
  private tracked: string[] | null = null;
  private trackedDirty = false;
  /**
   * The bytes a tracked file had before its first write since track() (null: it did not exist), so a
   * file written over and back again (the Angular CLI's .tsbuildinfo, twice per start) is no change.
   */
  private trackedBefore = new Map<string, Uint8Array | null>();

  constructor(fetchRemote: (path: string) => Uint8Array, handedOver: (data: Uint8Array) => boolean = () => false) {
    this.fetchRemote = fetchRemote;
    this.handedOver = handedOver;
  }

  /** Registers a remote file (fetched on first read). */
  addRemote(path: string, size: number): void {
    this.ensureDir(parent(path));
    this.dirs.get(parent(path))!.add(base(path));
    this.files.set(path, { data: null, size, mtimeMs: 0, ino: this.inos++ });
    this.touch(path);
  }

  /**
   * From now on, notes whether a file under `dirs` changes: written with other bytes, added,
   * removed or renamed. A file written again with the same bytes (SvelteKit rewrites Vite's
   * _svelte_metadata.json each start) is no change.
   */
  track(dirs: string[]): void {
    this.tracked = dirs.map(norm);
    this.trackedDirty = false;
    this.trackedBefore.clear();
  }

  /**
   * Whether a file under the tracked directories changed since track(); null if none are tracked.
   * A file whose bytes were written over is a change only if they differ from what it had then.
   */
  trackedChanged(): boolean | null {
    if (!this.tracked) return null;
    if (this.trackedDirty) return true;
    for (const [path, before] of this.trackedBefore) {
      const now = this.files.get(path)?.data;
      if (before === null ? now !== undefined : !now || !sameBytes(now, before)) return true;
    }
    return false;
  }

  private isTracked(path: string): boolean {
    return !!this.tracked && this.tracked.some((d) => path === d || path.startsWith(d + '/'));
  }

  private touch(path: string): void {
    if (!this.trackedDirty && this.isTracked(path)) this.trackedDirty = true;
  }

  /** A tracked file's bytes are about to be written over: what it had before, the first time. */
  private noteBytes(path: string, before: Uint8Array | null): void {
    if (this.trackedDirty || this.trackedBefore.has(path) || !this.isTracked(path)) return;
    this.trackedBefore.set(path, before);
  }

  watch(listener: WatchListener): () => void {
    this.watchers.add(listener);
    return () => this.watchers.delete(listener);
  }

  /**
   * Tells `listener` of changes to `path` and to the entries of the directory it is, and with
   * `recursive` to everything below it, as inotify (fs.watch) does. A change costs a lookup per
   * directory above the path, not a call per listener (an app may watch a thousand directories).
   */
  watchPath(path: string, recursive: boolean, listener: WatchListener): () => void {
    path = norm(path);
    const w: PathWatcher = { recursive, listener };
    let set = this.pathWatchers.get(path);
    if (!set) this.pathWatchers.set(path, (set = new Set()));
    set.add(w);
    return () => {
      set.delete(w);
      if (!set.size && this.pathWatchers.get(path) === set) this.pathWatchers.delete(path);
    };
  }

  exists(path: string): boolean {
    path = norm(path);
    return this.files.has(path) || this.dirs.has(path);
  }

  /** What is at `path`, without an error when nothing is (module resolution asks about many paths). */
  kind(path: string): 'file' | 'dir' | null {
    path = norm(path);
    return this.files.has(path) ? 'file' : this.dirs.has(path) ? 'dir' : null;
  }

  stat(path: string, syscall = 'stat'): VStat {
    path = norm(path);
    const f = this.files.get(path);
    if (f) return { kind: 'file', size: f.data ? f.data.length : f.size, mtimeMs: f.mtimeMs, ino: f.ino };
    if (this.dirs.has(path)) return { kind: 'dir', size: 4096, mtimeMs: this.dirMtimes.get(path) ?? 0, ino: 0 };
    throw new FsError('ENOENT', syscall, path);
  }

  /**
   * Records which of the project's files (under `root`, outside node_modules) are read from now on:
   * what the app's processes loaded (a thread's and a child process's reads come here), which a
   * diagnosis can tell from files nothing ran (see projectReads).
   */
  trackReads(root: string): void {
    this.reads = new Set();
    this.readsUnder = `${norm(root)}/`;
  }

  /** The project's files read since trackReads, relative to its root, or null when reads are not tracked. */
  projectReads(): string[] | null {
    return this.reads ? [...this.reads] : null;
  }

  read(path: string): Uint8Array {
    return this.readOwn(path, false).data;
  }

  /**
   * The file at `path` is an installed one as the host serves it: never written, renamed or read
   * into memory here (a large one read is held only weakly), so a read gets the host's bytes.
   */
  isInstalled(path: string): boolean {
    return this.files.get(norm(path))?.data === null;
  }

  /**
   * read() for a reader that would copy the bytes (readFileSync): `own` when they are its own, a large
   * remote file's bytes fetched for this read alone (a WebAssembly binary downloaded on the side,
   * 146 MB for Turbopack's: ~80 ms a copy), which are then not held here either.
   */
  readOwn(path: string, take = true): { data: Uint8Array; own: boolean } {
    path = norm(path);
    const f = this.files.get(path);
    if (!f) throw new FsError(this.dirs.has(path) ? 'EISDIR' : 'ENOENT', 'open', path);
    if (this.reads && this.reads.size < READS_MAX && path.startsWith(this.readsUnder) && !/\/node_modules\//.test(path)) this.reads.add(path.slice(this.readsUnder.length));
    if (f.data) return { data: f.data, own: false };
    // A remote file is an installed one, which the host serves the same each time: a large one
    // (a WebAssembly binary, read once to compile it: swc's 29 MB, beside its compiled code) is
    // fetched again if read once its reader let go of it, rather than kept for the run.
    const kept = f.weak?.deref();
    if (kept) return { data: kept, own: false };
    const data = this.fetchRemote(path);
    if (data.length >= KEEP_REMOTE_BELOW) {
      // Not a tracked file: a write of the same bytes back is no change only against bytes held here.
      if (take && !this.isTracked(path) && this.handedOver(data)) return { data, own: true };
      f.weak = new WeakRef(data);
    } else f.data = data;
    return { data, own: false };
  }

  write(path: string, data: Uint8Array, append = false): void {
    path = norm(path);
    if (this.dirs.has(path)) throw new FsError('EISDIR', 'open', path);
    const dir = parent(path);
    if (!this.dirs.has(dir)) throw new FsError('ENOENT', 'open', path);
    const existing = this.files.get(path);
    const now = Date.now();
    if (append && existing) return this.writeAt(path, data, 'end');
    // The old bytes are replaced, not changed in place: kept as they are (writeAt copies them). A
    // large remote file read is held weakly: its bytes, while they are still held, count too.
    const before = existing?.data ?? existing?.weak?.deref() ?? null;
    if (this.tracked && !(before && sameBytes(before, data))) {
      if (existing && !before) this.touch(path);
      else this.noteBytes(path, before);
    }
    this.files.set(path, { data, size: data.length, mtimeMs: now, ino: existing?.ino ?? this.inos++ });
    if (!existing) {
      this.dirs.get(dir)!.add(base(path));
      this.dirMtimes.set(dir, now);
    }
    this.emit(existing ? 'change' : 'rename', path);
  }

  /**
   * Writes `data` into a file at `position` ('end' appends), growing it in place: streamed writes
   * (a 40 MB webpack cache pack in 64 KB chunks) copy each byte once, not the whole file per write.
   */
  writeAt(path: string, data: Uint8Array, position: number | 'end'): void {
    path = norm(path);
    const existing = this.files.get(path);
    if (!existing) {
      const fresh = new Uint8Array((position === 'end' ? 0 : position) + data.length);
      fresh.set(data, position === 'end' ? 0 : position);
      return this.write(path, fresh);
    }
    const prev = existing.data ?? this.read(path);
    const at = position === 'end' ? prev.length : position;
    const size = Math.max(prev.length, at + data.length);
    // Only memory the file owns is written in place (arrays from elsewhere may be shared).
    let store = existing.store && existing.data?.buffer === existing.store.buffer ? existing.store : null;
    if (!store || store.length < size) {
      const grown = new Uint8Array(Math.max(size, (store?.length ?? prev.length) * 2, 4096));
      grown.set(prev);
      store = grown;
    }
    // Written in place: what it had is copied first, the first time (see trackedChanged).
    if (this.tracked && !this.trackedDirty && !this.trackedBefore.has(path) && this.isTracked(path)) this.noteBytes(path, prev.slice());
    store.set(data, at);
    existing.store = store;
    existing.data = store.subarray(0, size);
    existing.size = size;
    existing.mtimeMs = Date.now();
    this.emit('change', path);
  }

  mkdir(path: string, recursive = false): string | undefined {
    path = norm(path);
    if (this.dirs.has(path)) {
      if (recursive) return undefined;
      throw new FsError('EEXIST', 'mkdir', path);
    }
    if (this.files.has(path)) throw new FsError('EEXIST', 'mkdir', path);
    if (!this.dirs.has(parent(path))) {
      if (!recursive) throw new FsError('ENOENT', 'mkdir', path);
      const first = this.mkdir(parent(path), true);
      this.addDir(path);
      return first ?? path;
    }
    this.addDir(path);
    return path;
  }

  readdir(path: string): string[] {
    path = norm(path);
    const d = this.dirs.get(path);
    if (!d) throw new FsError(this.files.has(path) ? 'ENOTDIR' : 'ENOENT', 'scandir', path);
    return [...d].sort();
  }

  unlink(path: string): void {
    path = norm(path);
    if (!this.files.has(path)) throw new FsError(this.dirs.has(path) ? 'EISDIR' : 'ENOENT', 'unlink', path);
    this.files.delete(path);
    this.dirs.get(parent(path))?.delete(base(path));
    this.touch(path);
    this.emit('rename', path);
  }

  rmdir(path: string, recursive = false): void {
    path = norm(path);
    if (path === '/') throw new FsError('EBUSY', 'rmdir', path);
    const d = this.dirs.get(path);
    if (!d) throw new FsError(this.files.has(path) ? 'ENOTDIR' : 'ENOENT', 'rmdir', path);
    if (d.size && !recursive) throw new FsError('ENOTEMPTY', 'rmdir', path);
    for (const child of [...d]) {
      const p = join(path, child);
      if (this.dirs.has(p)) this.rmdir(p, true);
      else this.unlink(p);
    }
    this.dirs.delete(path);
    this.dirs.get(parent(path))?.delete(base(path));
    this.emit('rename', path);
  }

  /** As rename(2): a file replaces a file, a directory an empty directory, and a directory cannot go into itself. */
  rename(from: string, to: string): void {
    from = norm(from);
    to = norm(to);
    const f = this.files.get(from);
    if (!f && !this.dirs.has(from)) throw new FsError('ENOENT', 'rename', from);
    if (from === to) return;
    if (!this.dirs.has(parent(to))) throw new FsError(this.files.has(parent(to)) ? 'ENOTDIR' : 'ENOENT', 'rename', from);
    if (f) {
      if (this.dirs.has(to)) throw new FsError('EISDIR', 'rename', from);
      if (f.data === null) f.data = this.read(from);
      this.files.delete(from);
      this.dirs.get(parent(from))?.delete(base(from));
      this.files.set(to, { ...f, mtimeMs: Date.now() });
      this.dirs.get(parent(to))!.add(base(to));
      this.touch(from);
      this.touch(to);
      this.emit('rename', from);
      this.emit('rename', to);
      return;
    }
    if (to.startsWith(from + '/') || from === '/') throw new FsError('EINVAL', 'rename', from);
    if (this.files.has(to)) throw new FsError('ENOTDIR', 'rename', from);
    const target = this.dirs.get(to);
    if (target?.size) throw new FsError('ENOTEMPTY', 'rename', from);
    if (target) this.rmdir(to);
    this.mkdir(to);
    for (const child of this.readdir(from)) this.rename(join(from, child), join(to, child));
    this.rmdir(from);
  }

  private addDir(path: string): void {
    this.dirs.set(path, new Set());
    this.dirs.get(parent(path))?.add(base(path));
    this.dirMtimes.set(path, Date.now());
    this.emit('rename', path);
  }

  private ensureDir(path: string): void {
    if (this.dirs.has(path)) return;
    this.ensureDir(parent(path));
    this.dirs.set(path, new Set());
    this.dirs.get(parent(path))!.add(base(path));
  }

  private emit(event: 'rename' | 'change', path: string): void {
    for (const w of this.watchers) w(event, path);
    if (!this.pathWatchers.size) return;
    // The path's own listeners, its directory's, then those of the directories above that watch recursively.
    this.pathWatchers.get(path)?.forEach((w) => w.listener(event, path));
    if (path === '/') return;
    for (let dir = parent(path), direct = true; ; dir = parent(dir), direct = false) {
      this.pathWatchers.get(dir)?.forEach((w) => (direct || w.recursive) && w.listener(event, path));
      if (dir === '/') break;
    }
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** An empty, "." or ".." segment, or a trailing slash: what makes a path not normal. */
const NOT_NORMAL = /\/\/|\/\.\.?(\/|$)|.\/$/;

export function norm(path: string): string {
  if (!path.startsWith('/')) throw new FsError('EINVAL', 'resolve', path);
  // Most paths are normal already (every fs call and module resolution step normalizes one).
  if (!NOT_NORMAL.test(path)) return path;
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return '/' + out.join('/');
}

export function parent(path: string): string {
  const i = path.lastIndexOf('/');
  return i <= 0 ? '/' : path.slice(0, i);
}

function base(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function join(a: string, b: string): string {
  return a === '/' ? `/${b}` : `${a}/${b}`;
}

/**
 * Whether package `name` is installed where project file `from` (relative to `root`) imports it
 * from: a node_modules/<name>/package.json in its directory or one above it, up to the root, as
 * Node and bundlers resolve it (npm hoists what dependencies need there).
 */
export function installedFrom(vfs: Vfs, root: string, name: string, from: string): boolean {
  const parts = from.split('/').slice(0, -1);
  for (let n = parts.length; n >= 0; n--) {
    const dir = [norm(root), ...parts.slice(0, n)].join('/');
    if (vfs.exists(`${dir}/node_modules/${name}/package.json`)) return true;
  }
  return false;
}
