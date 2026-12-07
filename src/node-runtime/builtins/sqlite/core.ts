/**
 * SQLite for the node runtime (ADR 0009): the official SQLite WebAssembly
 * build (@sqlite.org/sqlite-wasm, loaded on demand) behind the APIs apps use:
 * better-sqlite3, sqlite3 and node:sqlite. Native addons cannot run in the
 * browser; the database engine is the same SQLite.
 *
 * Databases live in memory and are shared per file: every connection to
 * "notes.db" sees the same data, as with a file on disk. After writes the
 * database is serialized back to its file in the virtual file system, so a
 * later process (or fs.readFileSync) sees it, and an existing .db file in the
 * project is loaded when first opened.
 */

/* The parts of the @sqlite.org/sqlite-wasm API used here. */
export interface Sqlite3 {
  capi: {
    sqlite3_changes(db: number): number;
    sqlite3_last_insert_rowid(db: number): number | bigint;
    sqlite3_get_autocommit(db: number): number;
    sqlite3_errmsg(db: number): string;
    sqlite3_extended_errcode(db: number): number;
    sqlite3_js_rc_str(rc: number): string;
    sqlite3_bind_parameter_name(stmt: number, i: number): string | null;
    sqlite3_column_decltype?(stmt: number, i: number): string | null;
    sqlite3_column_type?(stmt: number, i: number): number;
    sqlite3_stmt_readonly?(stmt: number): number;
    sqlite3_js_db_export(db: number): Uint8Array;
    sqlite3_deserialize(db: number, schema: string, data: number, dbSize: number, bufSize: number, flags: number): number;
    SQLITE_DESERIALIZE_FREEONCLOSE: number;
    SQLITE_DESERIALIZE_RESIZEABLE: number;
  };
  wasm: { allocFromTypedArray(a: Uint8Array): number };
  oo1: { DB: new (filename: string, flags?: string) => OoDb };
  SQLite3Error: new (...a: unknown[]) => Error;
}

export interface OoDb {
  pointer: number;
  prepare(sql: string): OoStmt;
  exec(sql: string): unknown;
  close(): void;
  createFunction(opts: { name: string; xFunc: (ctx: number, ...args: unknown[]) => unknown; arity?: number; deterministic?: boolean }): unknown;
}

export interface OoStmt {
  pointer: number;
  columnCount: number;
  parameterCount: number;
  bind(index: number, value: unknown): OoStmt;
  clearBindings(): OoStmt;
  step(): boolean;
  reset(alsoClearBinds?: boolean): OoStmt;
  finalize(): void;
  get(index: number): unknown;
  getColumnName(i: number): string;
  getColumnNames(): string[];
}

let engine: Sqlite3 | null = null;

declare global {
  /** sqlite-wasm's start-up options, read by sqlite3.js as it loads. */
  var sqlite3ApiConfig: object | undefined;
  /** What sqlite3.js (bundleSqlite) defines: the engine's init. */
  var sandburgSqlite3: { default(options: object): Promise<Sqlite3> } | undefined;
}

/** Loads the engine; the runtime awaits this before running a program that uses SQLite. */
export async function loadSqlite(base: string, importScripts: (url: string) => void): Promise<void> {
  if (engine) return;
  // Its start-up warns that the OPFS file systems need a main-thread helper: we do not use them.
  const quiet = () => {};
  globalThis.sqlite3ApiConfig = { log: quiet, warn: quiet, error: quiet, debug: quiet };
  importScripts(`${base}/sqlite3.js`);
  const init = globalThis.sandburgSqlite3!.default;
  engine = await init({ locateFile: () => `${base}/sqlite3.wasm`, print: () => {}, printErr: () => {} });
  // The engine logs failed steps and similar diagnostics; the native packages do not.
  const config = (engine as unknown as { config?: Record<string, unknown> }).config;
  if (config) for (const k of ['log', 'warn', 'error', 'debug']) config[k] = () => {};
}

/**
 * Finalizes `stmt` once `owner`, the statement object the program had, is collected: the engine
 * keeps every prepared statement of an open database until then (~2 KB each), and the packages have
 * no way to finalize one (better-sqlite3, node:sqlite). `db.prepare(sql).get()` per request would
 * grow the engine's memory for as long as a server runs.
 */
export function finalizeWith(owner: object, stmt: OoStmt): void {
  statements.register(owner, stmt);
}
const statements = new FinalizationRegistry<OoStmt>((stmt) => {
  try {
    // Finalized already when its database closed: nothing to do then.
    stmt.finalize();
  } catch {
    // Not the program's concern.
  }
});

export function sqlite(): Sqlite3 {
  if (!engine) throw new Error('SQLite is not loaded (the runtime loads it when the app depends on better-sqlite3, sqlite3 or node:sqlite)');
  return engine;
}

/** Whether `stmt` makes no direct changes to the database file (SQLite's own check when exposed). */
export function isReadonly(stmt: OoStmt, source?: string): boolean {
  const fn = sqlite().capi.sqlite3_stmt_readonly;
  if (fn) return fn(stmt.pointer) !== 0;
  return !!source && /^\s*(select|with|pragma|explain|values)\b/i.test(source) && !/\b(insert|update|delete|replace)\b/i.test(source.replace(/'[^']*'/g, ''));
}

/**
 * Whether `sql` is a PRAGMA statement that sets `query_only` (e.g. `PRAGMA "query_only" = OFF`,
 * `PRAGMA query_only /*comment*\/ = OFF`, `PRAGMA main.[query_only](0)`). SQLite applies this
 * during `sqlite3_prepare_v2()` and reports the prepared statement as read-only, so read-only
 * handles must reject it before calling `db.prepare()`.
 */
function isQueryOnlyMutation(sql: string): boolean {
  const tokens: { word?: string; ident?: string; raw: string }[] = [];
  let i = 0;
  while (i < sql.length && tokens.length < 8) {
    const ch = sql[i];
    if (ch <= ' ') {
      i++;
      continue;
    }
    if (ch === ';' && tokens.length === 0) {
      i++;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === '`' || ch === "'") {
      let out = '';
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === ch) {
          if (sql[j + 1] === ch) {
            out += ch;
            j += 2;
            continue;
          }
          j++;
          break;
        }
        out += sql[j++];
      }
      tokens.push({ ident: out.toLowerCase(), raw: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === '[') {
      const end = sql.indexOf(']', i + 1);
      const inner = end < 0 ? sql.slice(i + 1) : sql.slice(i + 1, end);
      const next = end < 0 ? sql.length : end + 1;
      tokens.push({ ident: inner.toLowerCase(), raw: sql.slice(i, next) });
      i = next;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_$]/.test(sql[j])) j++;
      const w = sql.slice(i, j).toLowerCase();
      tokens.push({ word: w, ident: w, raw: w });
      i = j;
      continue;
    }
    tokens.push({ raw: ch });
    i++;
  }
  let idx = 0;
  if (tokens[idx]?.word === 'explain') {
    idx++;
    if (tokens[idx]?.word === 'query' && tokens[idx + 1]?.word === 'plan') idx += 2;
  }
  if (tokens[idx]?.word !== 'pragma') return false;
  idx++;
  if (!tokens[idx]?.ident) return false;
  if (tokens[idx + 1]?.raw === '.') idx += 2;
  return tokens[idx]?.ident === 'query_only' && (tokens[idx + 1]?.raw === '=' || tokens[idx + 1]?.raw === '(');
}

export interface FileAccess {
  exists(path: string): boolean;
  read(path: string): Uint8Array;
  write(path: string, data: Uint8Array): void;
  resolve(path: string): string;
}

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

interface Shared {
  db: OoDb;
  path: string | null;
  /** The file was in WAL mode: it is written back so, its -wal and -shm (replayed here) emptied. */
  wal: boolean;
  refs: number;
  dirty: boolean;
  timer: ReturnType<typeof nativeSetTimeout> | null;
  /** Where it is written back to (see flushDatabases). */
  files: FileAccess;
}

const shared = new Map<string, Shared>();

/**
 * Writes a database back to its file: the whole image first, then, for a WAL-mode file, its emptied
 * -wal and -shm (else SQLite on the developer's machine would replay their frames over it), as after
 * SQLite's own checkpoint; back in WAL mode, as it was. The app's own watchers of these files
 * (fs.watch, fs.watchFile) run as each is written and may throw once it is: the rest is written all the
 * same, so the file and its sidecars never disagree, and the first error is thrown after. A write that
 * did not happen stops it, and leaves the database dirty, for the next flush.
 */
function writeBack(s: Shared, path: string): void {
  const bytes = sqlite().capi.sqlite3_js_db_export(s.db.pointer);
  if (s.wal) bytes[18] = bytes[19] = 2;
  const failures: unknown[] = [];
  const write = (file: string, data: Uint8Array) => {
    try {
      s.files.write(file, data);
    } catch (error) {
      if (!holds(s.files, file, data)) throw error;
      failures.push(error);
    }
  };
  write(path, bytes);
  if (s.wal) for (const sidecar of [`${path}-wal`, `${path}-shm`]) if (s.files.exists(sidecar)) write(sidecar, new Uint8Array());
  s.dirty = false;
  if (failures.length) throw failures[0];
}

/** Whether a file holds these bytes: a write that threw happened all the same (a watcher threw), or did not. */
function holds(files: FileAccess, path: string, data: Uint8Array): boolean {
  if (!files.exists(path)) return false;
  const held = files.read(path);
  return held === data || (held.length === data.length && held.every((byte, i) => byte === data[i]));
}

/**
 * Writes every changed database back to its file now: the process exits (process.exit() right after
 * a write, as a seed script ends), and the timer that would have written it never fires. A transaction
 * still open is rolled back first, as a database file would not have it, and what was committed before
 * it is written. Each database is written whatever happens to another; the first failure is thrown after.
 */
export function flushDatabases(): void {
  let failure: { error: unknown } | null = null;
  for (const s of shared.values()) {
    if (!s.dirty || !s.path) continue;
    try {
      if (sqlite().capi.sqlite3_get_autocommit(s.db.pointer) === 0) s.db.exec('ROLLBACK');
      writeBack(s, s.path);
    } catch (error) {
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
}

const MAX_WAL_DB_BYTES = 512 << 20;

/**
 * A database file with its -wal's committed transactions applied, as SQLite reads the pair: the WAL's
 * frames whose salts are its header's and whose running checksums hold, up to the last commit frame
 * (one with the database's size in pages); a later, unfinished transaction is not the database's.
 * Without a valid WAL, the file as it is (https://sqlite.org/fileformat2.html#walformat).
 */
function withWal(db: Uint8Array, wal: Uint8Array | null): Uint8Array {
  const copy = () => Uint8Array.from(db);
  if (!wal || wal.length < 32) return copy();
  const view = new DataView(wal.buffer, wal.byteOffset, wal.byteLength);
  const magic = view.getUint32(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return copy();
  const bigEndian = magic === 0x377f0683;
  const pageSize = view.getUint32(8);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) return copy();
  const salts = [view.getUint32(16), view.getUint32(20)];
  // SQLite's checksum: over 32-bit words, in pairs, with the byte order the magic number names.
  let s0 = 0;
  let s1 = 0;
  const sum = (from: number, length: number) => {
    for (let i = from; i < from + length; i += 8) {
      s0 = (s0 + view.getUint32(i, !bigEndian) + s1) >>> 0;
      s1 = (s1 + view.getUint32(i + 4, !bigEndian) + s0) >>> 0;
    }
  };
  sum(0, 24);
  if (s0 !== view.getUint32(24) || s1 !== view.getUint32(28)) return copy();
  const committed = new Map<number, Uint8Array>();
  const pending = new Map<number, Uint8Array>();
  let pages = 0;
  for (let at = 32; at + 24 + pageSize <= wal.length; at += 24 + pageSize) {
    if (view.getUint32(at + 8) !== salts[0] || view.getUint32(at + 12) !== salts[1]) break;
    sum(at, 8);
    sum(at + 24, pageSize);
    if (s0 !== view.getUint32(at + 16) || s1 !== view.getUint32(at + 20)) break;
    pending.set(view.getUint32(at), wal.subarray(at + 24, at + 24 + pageSize));
    const size = view.getUint32(at + 4);
    if (size) {
      for (const [page, data] of pending) committed.set(page, data);
      pending.clear();
      pages = size;
    }
  }
  if (!pages) return copy();
  if (pages * pageSize > MAX_WAL_DB_BYTES) {
    throw Object.assign(new Error(`SQLite WAL database exceeds ${MAX_WAL_DB_BYTES} byte limit`), { code: 'SQLITE_FULL' });
  }
  const out = new Uint8Array(pages * pageSize);
  out.set(db.subarray(0, Math.min(db.length, out.length)));
  for (const [page, data] of committed) if (page >= 1 && page <= pages) out.set(data, (page - 1) * pageSize);
  return out;
}

/** Splits a SQL script into individual statements outside quotes and comments. */
function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (c === "'" || c === '"' || c === '`') {
      for (i++; i < sql.length; i++) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) i++;
          else break;
        }
      }
    } else if (c === '[') {
      const end = sql.indexOf(']', i + 1);
      if (end < 0) break;
      i = end;
    } else if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i + 2);
      if (nl < 0) break;
      i = nl;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) break;
      i = end + 1;
    } else if (c === ';') {
      const part = sql.slice(start, i).trim();
      if (part) out.push(part);
      start = i + 1;
    }
  }
  const tail = sql.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

const readonlyError = () => Object.assign(new Error('attempt to write a readonly database'), { code: 'SQLITE_READONLY', resultCode: 8 });

/** A database handle shared by every connection to the same file (or a private one for :memory:). */
export class Handle {
  private s: Shared;
  private files: FileAccess;
  readonly readOnly: boolean;
  closed = false;

  constructor(filename: string, files: FileAccess, opts: { create?: boolean; readOnly?: boolean } = {}) {
    this.files = files;
    this.readOnly = !!opts.readOnly;
    const memory = filename === ':memory:' || filename === '' || /^file::memory:/.test(filename);
    const path = memory ? null : files.resolve(filename);
    let s = path ? shared.get(path) : undefined;
    if (!s) {
      if (path && !files.exists(path) && opts.create === false) throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
      const db = new (sqlite().oo1.DB)(':memory:', 'c');
      let wal = false;
      try {
        if (path && files.exists(path)) {
          let bytes = files.read(path);
          if (bytes.length) {
            // A WAL-mode file (header bytes 18-19 = 2): its -wal's committed pages are the database's, and
            // the in-memory database sqlite3_deserialize makes has no WAL (SQLITE_CANTOPEN): it reads it
            // as a rollback-journal one.
            if (bytes[18] === 2 || bytes[19] === 2) {
              wal = true;
              bytes = withWal(bytes, files.exists(`${path}-wal`) ? files.read(`${path}-wal`) : null);
              bytes[18] = bytes[19] = 1;
            }
            const { capi, wasm } = sqlite();
            const plain = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const p = wasm.allocFromTypedArray(plain);
            const rc = capi.sqlite3_deserialize(db.pointer, 'main', p, plain.length, plain.length, capi.SQLITE_DESERIALIZE_FREEONCLOSE | capi.SQLITE_DESERIALIZE_RESIZEABLE);
            if (rc !== 0) throw Object.assign(new Error('file is not a database'), { code: 'SQLITE_NOTADB' });
            try {
              db.exec('PRAGMA schema_version');
            } catch {
              const errCode = capi.sqlite3_extended_errcode(db.pointer);
              throw Object.assign(new Error(capi.sqlite3_errmsg(db.pointer) || 'file is not a database'), {
                code: (errCode ? capi.sqlite3_js_rc_str(errCode) : '') || 'SQLITE_NOTADB',
              });
            }
          }
        } else if (path) files.write(path, new Uint8Array());
      } catch (e) {
        db.close();
        throw e;
      }
      s = { db, path, wal, refs: 0, dirty: false, timer: null, files };
      if (path) shared.set(path, s);
    }
    s.refs++;
    this.s = s;
  }

  get db(): OoDb {
    if (this.closed) throw new TypeError('The database connection is not open');
    return this.s.db;
  }

  get pointer(): number {
    return this.db.pointer;
  }

  get path(): string | null {
    return this.s.path;
  }

  get inTransaction(): boolean {
    return sqlite().capi.sqlite3_get_autocommit(this.s.db.pointer) === 0;
  }

  /** Prepares a statement, refusing mutating query_only PRAGMAs before SQLite prepares them on read-only handles. */
  prepare(sql: string): OoStmt {
    if (this.readOnly && isQueryOnlyMutation(sql)) throw readonlyError();
    return this.db.prepare(sql);
  }

  /** Rejects mutating statements on a read-only connection before they run. */
  assertWritable(stmt?: OoStmt, source?: string): void {
    if (this.readOnly && (!stmt || !isReadonly(stmt, source))) throw readonlyError();
  }

  /** Runs a SQL string on this connection, enforcing query_only when opened read-only. */
  exec(sql: string): void {
    const db = this.db;
    if (!this.readOnly) {
      db.exec(sql);
      this.touch();
      return;
    }
    const parts = splitSqlStatements(sql);
    const check = db.prepare('PRAGMA query_only');
    let prevQueryOnly = 0;
    try {
      if (check.step()) prevQueryOnly = Number(check.get(0));
    } finally {
      check.finalize();
    }
    if (!prevQueryOnly) db.exec('PRAGMA query_only = ON');
    try {
      for (const part of parts) {
        const stripped = part.replace(/^(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?(?:\*\/|$)|\s)+/g, '');
        if (!stripped) continue;
        const stmt = this.prepare(part);
        try {
          if (!isReadonly(stmt, part)) throw readonlyError();
        } finally {
          stmt.finalize();
        }
        db.exec(part);
      }
    } finally {
      if (!prevQueryOnly) {
        try {
          db.exec('PRAGMA query_only = OFF');
        } catch {}
      }
    }
  }

  /** Marks the database changed; it is written back to its file shortly (outside transactions). */
  touch(): void {
    const s = this.s;
    if (!s.path || this.readOnly) return;
    s.dirty = true;
    s.timer ??= nativeSetTimeout(() => this.flush(), 20);
  }

  flush(): void {
    const s = this.s;
    if (s.timer !== null) {
      nativeClearTimeout(s.timer);
      s.timer = null;
    }
    if (s.refs <= 0 || !s.dirty || !s.path) return;
    if (this.inTransaction) {
      s.timer = nativeSetTimeout(() => this.flush(), 20);
      return;
    }
    writeBack(s, s.path);
  }

  close(): void {
    if (this.closed) return;
    const s = this.s;
    const last = s.refs <= 1;
    if (last) {
      if (s.timer !== null) {
        nativeClearTimeout(s.timer);
        s.timer = null;
      }
      if (s.dirty && s.path) {
        if (this.inTransaction) s.db.exec('ROLLBACK');
        writeBack(s, s.path);
      }
    } else {
      this.flush();
    }
    this.closed = true;
    if (--s.refs === 0) {
      if (s.timer !== null) {
        nativeClearTimeout(s.timer);
        s.timer = null;
      }
      if (s.path) shared.delete(s.path);
      s.db.close();
    }
  }

  changes(): number {
    return sqlite().capi.sqlite3_changes(this.pointer);
  }

  lastInsertRowid(bigint: boolean): number | bigint {
    const id = sqlite().capi.sqlite3_last_insert_rowid(this.pointer);
    return bigint ? BigInt(id) : Number(id);
  }

  /** The current error as SQLite reports it: message and extended code name (SQLITE_CONSTRAINT_UNIQUE). */
  lastError(): { message: string; code: string; primary: string; errno: number } {
    const { capi } = sqlite();
    const errno = capi.sqlite3_extended_errcode(this.pointer);
    const code = capi.sqlite3_js_rc_str(errno) ?? 'SQLITE_ERROR';
    const primary = capi.sqlite3_js_rc_str(errno & 0xff) ?? 'SQLITE_ERROR';
    return { message: capi.sqlite3_errmsg(this.pointer), code, primary, errno: errno & 0xff };
  }
}

/** An error thrown by the engine, as SQLite reports it: message, extended code name, primary code name and number. */
export function describeError(e: unknown, handle?: Handle): { message: string; code: string; primary: string; errno: number } | null {
  if (!e || typeof e !== 'object' || ((e as Error).name !== 'SQLite3Error' && typeof (e as { resultCode?: unknown }).resultCode !== 'number')) return null;
  const rc = (e as { resultCode?: number }).resultCode;
  if (typeof rc === 'number' && rc !== 0) {
    const { capi } = sqlite();
    return {
      message: (e as Error).message.replace(/^[A-Z0-9_]+: sqlite3 result code \d+: /, ''),
      code: capi.sqlite3_js_rc_str(rc) ?? 'SQLITE_ERROR',
      primary: capi.sqlite3_js_rc_str(rc & 0xff) ?? 'SQLITE_ERROR',
      errno: rc & 0xff,
    };
  }
  return handle ? handle.lastError() : { message: (e as Error).message, code: 'SQLITE_ERROR', primary: 'SQLITE_ERROR', errno: 1 };
}

/** Resets a statement after a failed step (reset() reports the step's error again; it is already being handled). */
export function safeReset(stmt: OoStmt | null): void {
  try {
    stmt?.reset();
  } catch {
    // the same error
  }
}

/** Column names of a prepared statement (none for statements that return no data). */
export function columnNames(stmt: OoStmt): string[] {
  return stmt.columnCount ? stmt.getColumnNames() : [];
}

export type BindValue = null | number | bigint | string | Uint8Array;

/**
 * Binds parameters the way the APIs do: `?`/`?NNN` take positional values in
 * order; named ones (:name, @name, $name) come from an object, keyed by the
 * bare name (better-sqlite3, node:sqlite) or with the prefix (sqlite3).
 */
export function bindAll(stmt: OoStmt, positional: unknown[], named: Record<string, unknown> | null, convert: (v: unknown) => BindValue, opts: { prefixedKeys?: boolean; strictCount?: boolean; allowUnknownNamed?: boolean }): void {
  const { capi } = sqlite();
  let next = 0;
  const knownBare = new Set<string>();
  const knownPrefixed = new Set<string>();
  for (let i = 1; i <= stmt.parameterCount; i++) {
    const name = capi.sqlite3_bind_parameter_name(stmt.pointer, i);
    let value: unknown;
    if (!name || name.startsWith('?')) {
      if (next >= positional.length) {
        if (opts.strictCount) throw new RangeError('Too few parameter values were provided');
        value = null;
      } else value = positional[next++];
    } else {
      const bare = name.slice(1);
      knownPrefixed.add(name);
      knownBare.add(bare);
      if (named && opts.prefixedKeys && Object.hasOwn(named, name)) value = named[name];
      else if (named && Object.hasOwn(named, bare)) value = named[bare];
      else if (opts.strictCount) throw new RangeError(`Missing named parameter "${bare}"`);
      else value = null;
    }
    stmt.bind(i, convert(value));
  }
  if (opts.strictCount && next < positional.length) throw new RangeError('Too many parameter values were provided');
  if (named && opts.allowUnknownNamed === false) {
    for (const k of Object.keys(named)) {
      if (!(opts.prefixedKeys && knownPrefixed.has(k)) && !knownBare.has(k)) {
        throw Object.assign(new Error(`Unknown named parameter '${k}'`), { code: 'ERR_INVALID_STATE' });
      }
    }
  }
}

/** Splits call arguments into positional values and a named-parameter object (arrays are spread). */
export function splitParams(args: unknown[]): { positional: unknown[]; named: Record<string, unknown> | null } {
  const positional: unknown[] = [];
  let named: Record<string, unknown> | null = null;
  for (const a of args) {
    if (Array.isArray(a)) positional.push(...a);
    else if (a !== null && typeof a === 'object' && !(a instanceof Uint8Array) && !(a instanceof ArrayBuffer)) {
      const proto = Object.getPrototypeOf(a);
      if (proto === Object.prototype || proto === null) named = { ...(named ?? {}), ...(a as Record<string, unknown>) };
      else positional.push(a);
    } else positional.push(a);
  }
  return { positional, named };
}

/** Reads the current row: column names → values (blobs as Buffers when `toBuffer` is given). */
export function readRow(stmt: OoStmt, names: string[], mode: 'object' | 'array' | 'null-proto', toBuffer: (u: Uint8Array) => unknown, bigints: boolean): unknown {
  const colType = sqlite().capi.sqlite3_column_type;
  const values = names.map((_, i) => {
    let v = stmt.get(i);
    if (v instanceof Uint8Array) v = toBuffer(v);
    else if (bigints && typeof v === 'number' && (colType ? colType(stmt.pointer, i) === 1 : Number.isInteger(v))) v = BigInt(v);
    else if (!bigints && typeof v === 'bigint') v = Number(v);
    return v;
  });
  if (mode === 'array') return values;
  const row: Record<string, unknown> = mode === 'null-proto' ? Object.create(null) : {};
  names.forEach((n, i) => (row[n] = values[i]));
  return row;
}
