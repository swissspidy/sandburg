/**
 * Content-addressed snapshot store (ADR 0002).
 *
 * A blob is a file's bytes, stored under its sha256. A snapshot is a manifest
 * of path → blob hash; its id is the sha256 of the canonical manifest, so the
 * same file tree always has the same id, whatever its source. Runs record the
 * snapshot id, which makes "load snapshot X in a tab" possible later.
 *
 * Layout: <root>/blobs/ab/<sha256>, <root>/snapshots/<id>.json
 */
import { createHash, type Hash } from 'node:crypto';
import { access, link, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FileContent, FileTree } from './types.ts';
import { renameRetrying } from './rename-retrying.ts';

/** A file tree by content: path → the sha256 of its bytes. */
export interface SnapshotManifest {
  /** Path → sha256 of the file's bytes. */
  files: Record<string, string>;
}

/** A stored snapshot: its manifest, id (the manifest's digest), name and when it was stored. */
export interface SnapshotRecord extends SnapshotManifest {
  id: string;
  /** Informational; not part of the id. The first stored record's stays: later puts of the tree never replace it. */
  name: string;
  createdAt: string;
}

const SNAPSHOT_ID = /^[0-9a-f]{64}$/;
const RECORD = /^[0-9a-f]{64}\.json$/;

/** The snapshot id of a run whose project did not load (RunResult.project.snapshotId): no tree has it. */
export const NO_SNAPSHOT = '0'.repeat(64);

export function contentBytes(content: FileContent): Buffer {
  return typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content.base64, 'base64');
}

function blobHash(content: FileContent): string {
  return createHash('sha256').update(contentBytes(content)).digest('hex');
}

/**
 * Adds a file tree to a cache key's hash (dev caches, Vite seeds), injectively: each file as its
 * kind, then its path and its bytes, each with its length. With separators alone one project could
 * spell another (a file holding "x\0b.js\0y" stood for two files, a text file holding
 * '{"base64":"AA=="}' for a binary one) and share what its runs start from. (Text whose lone
 * surrogates differ is the same bytes, as it is on disk.)
 */
export function hashFiles(hash: Hash, files: FileTree): Hash {
  const field = (bytes: Buffer) => {
    const length = Buffer.alloc(8);
    length.writeBigUInt64BE(BigInt(bytes.length));
    hash.update(length).update(bytes);
  };
  for (const path of Object.keys(files).sort()) {
    hash.update(typeof files[path] === 'string' ? 't' : 'b');
    // As JSON, which escapes a lone surrogate: as UTF-8, "a\ud800" and "a\udfff" are both "a\ufffd".
    field(Buffer.from(JSON.stringify(path), 'utf8'));
    field(contentBytes(files[path]));
  }
  return hash;
}

/** Sets a path entry as an own property so `__proto__` neither mutates the prototype nor is silently dropped. */
function setOwn<T>(map: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

export function manifestOf(files: FileTree): SnapshotManifest {
  const out: Record<string, string> = {};
  for (const path of Object.keys(files).sort()) setOwn(out, path, blobHash(files[path]));
  return { files: out };
}

/**
 * Snapshot id: sha256 over a JSON [path, blob] line per file, in sorted path order: JSON has no raw
 * newline and quotes what it holds, so no path can spell two entries ("path\0blob\n" lines could).
 */
export function snapshotId(manifest: SnapshotManifest): string {
  const hash = createHash('sha256');
  for (const path of Object.keys(manifest.files).sort()) hash.update(`${JSON.stringify([path, manifest.files[path]])}\n`);
  return hash.digest('hex');
}

/** File trees on disk by content (see the module's comment): put() a tree, get() it back by id or prefix. */
export class SnapshotStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  /** Stores a file tree under its snapshot id, and returns the id. */
  async put(files: FileTree, name: string): Promise<string> {
    const manifest = manifestOf(files);
    const id = snapshotId(manifest);
    const recordPath = join(this.root, 'snapshots', `${id}.json`);
    if (await exists(recordPath)) return id;
    for (const [path, hash] of Object.entries(manifest.files)) {
      const blobPath = this.blobPath(hash);
      if (!(await exists(blobPath))) await atomicWrite(blobPath, contentBytes(files[path]));
    }
    const record: SnapshotRecord = { id, name, createdAt: new Date().toISOString(), files: manifest.files };
    // A put of the same tree may have stored its record since the check above: that one stays.
    await atomicWrite(recordPath, JSON.stringify(record, null, 2) + '\n', { replace: false });
    return id;
  }

  /** Resolves a full id or a unique prefix (≥ 8 hex chars). */
  async resolve(ref: string): Promise<string> {
    if (SNAPSHOT_ID.test(ref)) return ref;
    if (!/^[0-9a-f]{8,63}$/.test(ref)) throw new Error(`not a snapshot id: ${ref}`);
    const names = await readdir(join(this.root, 'snapshots')).catch(() => [] as string[]);
    // Records only: a write's temp file (<id>.json.<pid>.<rand>, left by a crash before its rename) is none.
    const matches = names.filter((n) => RECORD.test(n) && n.startsWith(ref)).map((n) => n.slice(0, -'.json'.length));
    if (matches.length !== 1) throw new Error(`snapshot ${ref}: ${matches.length === 0 ? 'not found' : 'ambiguous'}`);
    return matches[0];
  }

  /** A stored snapshot and its files, by id or unique prefix; throws on a blob whose bytes do not match its hash. */
  async get(ref: string): Promise<{ record: SnapshotRecord; files: FileTree }> {
    const id = await this.resolve(ref);
    const text = await readFile(join(this.root, 'snapshots', `${id}.json`), 'utf8').catch((err: NodeJS.ErrnoException) => {
      throw err.code === 'ENOENT' ? new Error(`snapshot ${ref}: not found`) : err;
    });
    const record = JSON.parse(text) as SnapshotRecord;
    const files: FileTree = {};
    for (const [path, hash] of Object.entries(record.files)) {
      const buf = await readFile(this.blobPath(hash));
      if (createHash('sha256').update(buf).digest('hex') !== hash) throw new Error(`corrupt blob ${hash} (${path})`);
      setOwn(files, path, isText(buf) ? buf.toString('utf8') : { base64: buf.toString('base64') });
    }
    return { record, files };
  }

  private blobPath(hash: string): string {
    return join(this.root, 'blobs', hash.slice(0, 2), hash);
  }
}

export function isText(buf: Buffer): boolean {
  if (buf.includes(0)) return false;
  return Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

/** Writes a file whole or not at all; with `replace: false`, a file already at `path` is kept. */
async function atomicWrite(path: string, data: string | Buffer, { replace = true } = {}): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(tmp, data);
    // link() never replaces; a file system without hard links gets the rename.
    // On Windows a rename over a blob another put is renaming or reading fails while that handle is open.
    if (replace) await renameRetrying(tmp, path);
    else
      await link(tmp, path).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') return renameRetrying(tmp, path);
      });
  } finally {
    // Best effort (a scanner may hold it on Windows): resolve() does not count a temp file. `recursive`
    // only makes Node apply maxRetries; tmp is always a file.
    await rm(tmp, { force: true, recursive: true, maxRetries: 3 }).catch(() => {});
  }
}
