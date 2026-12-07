/**
 * Installs the packages of an npm lockfile from a content-addressed store of unpacked packages
 * (ADR 0032), as npm itself would unpack them: npm resolves the tree (`npm install
 * --package-lock-only`), and each package's tarball, read from npm's cache by its integrity, is
 * unpacked once into the store and hard-linked into every install that has it (as pnpm and Bun
 * do). npm unpacks Next.js's 8,700 files in ~9 s; unpacking here takes ~2 s, and linking it into a
 * later install ~0.1 s.
 *
 * What ends up in node_modules is what `npm install --ignore-scripts --omit=optional` writes: the
 * same files with the same contents and modes (pacote's rules: links and directories in the
 * tarball are skipped, .gitignore becomes .npmignore), the bin links in each node_modules/.bin
 * (bin-links' rules: by depth, then path, the first package wins a name; a linked binary is
 * executable and loses a CRLF after its #! line) and npm's hidden lockfile. A lockfile this does not handle
 * (links, git dependencies, packages with their own shrinkwrap) returns false, and npm installs.
 *
 * Unpacking and linking run in worker threads (this module is also their script), off the host's
 * event loop: the host serves the tab's page while an install runs.
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { createHash, randomBytes } from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { availableParallelism, homedir } from 'node:os';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { TarReader, type TarFile } from './browser-npm/tar.ts';
import { installsOffline, npmCommand } from './npm-cli.ts';

interface LockEntry {
  version?: string;
  resolved?: string;
  integrity?: string;
  optional?: boolean;
  inBundle?: boolean;
  link?: boolean;
  hasShrinkwrap?: boolean;
  optionalDependencies?: Record<string, string>;
}

/** One package to place: its tarball (in npm's cache), its store directory and where it goes. */
interface Job {
  tarball: string;
  integrity: string;
  store: string;
  /** null: only into the store. */
  dest: string | null;
}

/** What a worker reports for a placed package: its package.json's name and bin. */
interface Placed {
  name?: string;
  bin?: unknown;
}

const WORKER_TAG = 'sandburg-package-store';

if (!isMainThread && (workerData as { tag?: string } | null)?.tag === WORKER_TAG) {
  parentPort!.on('message', ({ id, job }: { id: number; job: Job }) => {
    place(job).then(
      (placed) => parentPort!.postMessage({ id, placed }),
      (e: unknown) => parentPort!.postMessage({ id, error: e instanceof Error ? e.message : String(e) }),
    );
  });
}

/**
 * Installs `dir`'s package-lock.json into dir/node_modules from the store (unpacking what it does
 * not have yet), as `npm install --omit=optional` (or without omitOptional, `npm install`) would.
 * Returns false, having changed nothing, for a lockfile it does not handle.
 */
export async function installFromLockfile(dir: string, storeRoot: string, log: (line: string) => void, omitOptional = true): Promise<boolean> {
  const lock = JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8')) as Lockfile;
  if (!lock.packages || (lock.lockfileVersion ?? 1) < 2) return false;
  // Without --omit=optional, npm installs the optional packages that pass its platform checks: npm's.
  if (!omitOptional && Object.values(lock.packages).some((e) => e.optional)) return false;
  if (Object.entries(lock.packages).some(([location, e]) => location !== '' && (!isInstallLocation(location) || e.link || e.hasShrinkwrap))) return false;
  const { installed, omitted } = partition(lock.packages);
  // npm writes no node_modules (nor its hidden lockfile) for an empty tree.
  if (!installed.length && !omitted.length) return true;
  // Bundled packages come inside their parent's tarball.
  const fetched = installed.filter(([, e]) => !e.inBundle);
  if (fetched.some(([, e]) => !e.resolved || !e.integrity || !contentHash(e.integrity))) return false;

  const { cache } = await npmConfig();
  const tarballOf = (e: LockEntry) => contentPath(cache, e.integrity!);
  const storeOf = (e: LockEntry) => storePath(storeRoot, e.integrity!);
  // Tarballs npm's cache does not have yet (a cold ~/.npm), and that the store does not have either.
  const missing = [...new Set(fetched.filter(([, e]) => !existsSync(storeOf(e)) && !existsSync(tarballOf(e))).map(([, e]) => e.resolved!))];
  if (missing.length) {
    // Offline, they are not fetched: npm installs from what its cache has, or says what it lacks.
    if (installsOffline()) return false;
    for (let i = 0; i < missing.length; i += 50) {
      await npm(['cache', 'add', ...missing.slice(i, i + 50)], dir).catch(() => {});
    }
    if (fetched.some(([, e]) => !existsSync(storeOf(e)) && !existsSync(tarballOf(e)))) return false;
  }

  const nm = join(dir, 'node_modules');
  const jobs = fetched.map(([location, e]) => ({ location, job: { tarball: tarballOf(e), integrity: e.integrity!, store: storeOf(e), dest: join(dir, location) } }));
  // Large tarballs first, so the last worker to finish does not start Next.js last.
  const size = (p: string) => {
    try {
      return statSync(p).size;
    } catch {
      return 0;
    }
  };
  jobs.sort((a, b) => size(b.job.tarball) - size(a.job.tarball));
  try {
    const placed = new Map<string, Placed>();
    // Packages being unpacked ahead (unpackAhead, unpackHint) are linked once they are in the store;
    // those still waiting for a thread are unpacked here.
    takeQueued();
    const ahead = jobs.filter((j) => unpacking.has(j.job.store));
    const now = jobs.filter((j) => !unpacking.has(j.job.store));
    // All settled before a failure is handled: npm then installs into node_modules, and a job still
    // linking there would race it.
    const results = await Promise.allSettled([
      runJobs(now.map((j) => j.job), (i, p) => placed.set(now[i].location, p)),
      ...ahead.map(async (j) => {
        await unpacking.get(j.job.store);
        await runJobs([j.job], (_, p) => placed.set(j.location, p));
      }),
    ]);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    if (failed) throw failed.reason;
    // Bundled packages: their package.json, as their parent's tarball had it.
    for (const [location] of installed.filter(([, e]) => e.inBundle)) {
      try {
        placed.set(location, JSON.parse(readFileSync(join(dir, location, 'package.json'), 'utf8')) as Placed);
      } catch {
        // not in the parent's tarball after all; npm would leave it out too
      }
    }
    // npm leaves the directories it made for omitted packages (a scope's, a nested node_modules).
    for (const location of omitted) if (!omitted.some((o) => location.startsWith(`${o}/`))) mkdirSync(dirname(join(dir, location)), { recursive: true });
    linkBins(dir, placed);
    // npm's record of the tree it installed (node_modules/.package-lock.json): the lockfile's
    // packages as installed.
    const hidden = { ...lock, packages: Object.fromEntries(installed) };
    await writeFile(join(nm, '.package-lock.json'), `${JSON.stringify(hidden, null, 2)}\n`, { flag: 'wx' });
  } catch (e) {
    rmSync(nm, { recursive: true, force: true });
    log(`package store: ${e instanceof Error ? e.message : String(e)}; npm installs instead`);
    return false;
  }
  return true;
}

/** A package name's segment: not empty, `.` or `..`, and without separators, NUL or a drive colon. */
const SEGMENT = String.raw`(?!\.\.?(?:/|$))[^/\\\0:]+`;
const PACKAGE = String.raw`(?:@${SEGMENT}/)?${SEGMENT}`;
const LOCATION = new RegExp(String.raw`^node_modules/${PACKAGE}(?:/node_modules/${PACKAGE})*$`);

/**
 * Whether a lockfile location is a package's place strictly inside the install's node_modules
 * (`node_modules/a`, `node_modules/@s/a/node_modules/b`): never `..`, `.`, an empty segment, an
 * absolute path or a backslash, which would put files outside it.
 */
export function isInstallLocation(location: string): boolean {
  return location.length <= 4096 && LOCATION.test(location);
}

interface Lockfile {
  lockfileVersion?: number;
  packages?: Record<string, LockEntry>;
}

/** --omit=optional: what only optional dependencies need is left out (with what is nested inside it). */
function partition(packages: Record<string, LockEntry>): { installed: [string, LockEntry][]; omitted: string[] } {
  const installed: [string, LockEntry][] = [];
  const omitted: string[] = [];
  for (const [location, entry] of Object.entries(packages)) {
    if (location === '') continue;
    if (entry.optional || omitted.some((o) => location.startsWith(`${o}/`))) omitted.push(location);
    else installed.push([location, entry]);
  }
  return { installed, omitted };
}

/** A package an install of a lockfile has in node_modules (links to directories elsewhere aside). */
export interface InstalledPackage {
  location: string;
  version: string;
  optionalDependencies?: Record<string, string>;
}

/** The packages `npm install --omit=optional` of a lockfile puts in node_modules (and the store does). */
export function installedPackages(lock: Lockfile): InstalledPackage[] {
  return partition(lock.packages ?? {})
    .installed.filter(([location, e]) => location.startsWith('node_modules/') && !e.link && e.version)
    .map(([location, e]) => ({ location, version: e.version!, optionalDependencies: e.optionalDependencies }));
}

/**
 * Removes packages from the store that no install links any more (their package.json has no other
 * link) and that were unpacked over a day ago. An install never depends on the store's copy: one
 * that is linking a package as it goes falls back to npm.
 */
export async function sweepStore(storeRoot: string): Promise<void> {
  for (const name of await readdir(storeRoot).catch(() => [] as string[])) {
    const dir = join(storeRoot, name);
    // Unpacking that did not finish (its process ended) is left a day as well.
    const tmp = name.includes('.tmp-');
    const st = await lstat(tmp ? dir : join(dir, 'package.json')).catch(() => null);
    if (st && (tmp || st.nlink === 1) && st.mtimeMs < Date.now() - 24 * 3600_000) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** sha512-… (or the strongest hash an integrity string has) as a cacache content path's parts. */
function contentHash(integrity: string): { algorithm: string; hex: string; base64: string } | null {
  for (const algorithm of ['sha512', 'sha384', 'sha256', 'sha1']) {
    const hit = integrity.split(/\s+/).find((h) => h.startsWith(`${algorithm}-`));
    if (hit) {
      const base64 = hit.slice(algorithm.length + 1).replace(/\?.*$/, '');
      const hex = Buffer.from(base64, 'base64').toString('hex');
      if (hex) return { algorithm, hex, base64 };
    }
  }
  return null;
}

/**
 * npm's cache directory and registries (`npm config ls`), asked once per process: the registry, and
 * those of scopes (`@acme:registry`). Asked from the home directory: the user's and the machine's
 * configuration, as npm reads it in an install directory, without the .npmrc of a project the
 * process happens to be started in (an untrusted one could name a registry of its own).
 */
export function npmConfig(): Promise<NpmConfig> {
  config ??= new Promise((done) => {
    let out = '';
    const finish = () => {
      let listed: Record<string, unknown> = {};
      try {
        listed = JSON.parse(out) as Record<string, unknown>;
      } catch {
        // npm did not answer: its defaults.
      }
      const url = (value: unknown) => (typeof value === 'string' && value ? (value.endsWith('/') ? value : `${value}/`) : null);
      const registry = url(listed.registry) ?? 'https://registry.npmjs.org/';
      const scoped = Object.entries(listed).flatMap(([key, value]) => (/^@[^:]+:registry$/.test(key) ? [url(value)] : []));
      done({ cache: typeof listed.cache === 'string' && listed.cache ? listed.cache : join(homedir(), '.npm'), registry, registries: [registry, ...scoped.filter((r): r is string => r !== null)] });
    };
    let child;
    try {
      child = spawn(...npmCommand(['config', 'ls', '-l', '--json']), { cwd: homedir(), stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      // No npm to ask (npmCommand): npm's defaults, as when it fails to start.
      return finish();
    }
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.on('error', finish);
    child.on('close', finish);
  });
  return config;
}
interface NpmConfig {
  cache: string;
  /** The default registry, with a trailing slash. */
  registry: string;
  /** Every registry npm is configured with: the default and the scopes'. */
  registries: string[];
}
let config: Promise<NpmConfig> | undefined;

/** Where npm's cache (cacache) keeps a tarball with this integrity. */
function contentPath(cache: string, integrity: string): string {
  const { algorithm, hex } = contentHash(integrity)!;
  return join(cache, '_cacache', 'content-v2', algorithm, hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
}

function storePath(storeRoot: string, integrity: string): string {
  const { algorithm, hex } = contentHash(integrity)!;
  return join(storeRoot, `${algorithm}-${hex}`);
}

/** The integrity of a tarball URL that npm's cache has fetched (its index entry), if any. */
function cachedIntegrity(cache: string, url: string): string | null {
  const key = `make-fetch-happen:request-cache:${url}`;
  const hash = createHash('sha256').update(key).digest('hex');
  try {
    const lines = readFileSync(join(cache, '_cacache', 'index-v5', hash.slice(0, 2), hash.slice(2, 4), hash.slice(4)), 'utf8').split('\n');
    for (const line of lines.reverse()) {
      const json = line.slice(line.indexOf('\t') + 1);
      if (!json) continue;
      const entry = JSON.parse(json) as { key?: string; integrity?: string | null };
      if (entry.key === key) return entry.integrity ?? null;
    }
  } catch {
    // not fetched, or an entry npm would not read either
  }
  return null;
}

/** Store directories being unpacked ahead of an install (unpackAhead, unpackHint). */
const unpacking = new Map<string, Promise<void>>();

/**
 * Unpacks into the store, while npm resolves the tree, the packages an install will probably have:
 * those of a lockfile the install starts from, and dependencies pinned to a version whose tarball
 * npm's cache has (`"next": "16.4.2"`). A guess costs only CPU: the install uses a package from the
 * store only when its lockfile names the same integrity.
 */
export async function unpackAhead(dir: string, dependencies: Record<string, string>, storeRoot: string): Promise<void> {
  const { cache, registry } = await npmConfig();
  const integrities = new Set<string>();
  try {
    const lock = JSON.parse(await readFile(join(dir, 'package-lock.json'), 'utf8')) as Lockfile;
    for (const [, e] of partition(lock.packages ?? {}).installed) if (e.integrity && !e.inBundle && contentHash(e.integrity)) integrities.add(e.integrity);
  } catch {
    // no lockfile
  }
  for (const [name, spec] of Object.entries(dependencies)) {
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(spec)) continue;
    const integrity = cachedIntegrity(cache, `${registry}${name}/-/${name.split('/').pop()}-${spec}.tgz`);
    if (integrity && contentHash(integrity)) integrities.add(integrity);
  }
  await Promise.all([...integrities].map((integrity) => unpackOne(cache, storeRoot, integrity)));
}

/**
 * Unpacks into the store a package npm's resolution has just picked (the resolver reports each one
 * it places, see resolver.ts), if npm's cache has its tarball: unpacking goes on while npm resolves
 * the rest. A guess, as unpackAhead's: npm may pick another version in the end.
 */
export function unpackHint(integrity: string, storeRoot: string): void {
  if (!contentHash(integrity)) return;
  void npmConfig().then(({ cache }) => unpackOne(cache, storeRoot, integrity));
}

/** Packages waiting for a thread to unpack them ahead, oldest first. */
const queued: { job: Job; done: () => void }[] = [];
/** Threads unpacking ahead (two: npm's resolution keeps a core), and those without a job. */
const aheadWorkers: Worker[] = [];
const idleWorkers: Worker[] = [];

/** Unpacks one package ahead (settles when it is in the store, or not: the install then unpacks it). */
function unpackOne(cache: string, storeRoot: string, integrity: string): Promise<void> {
  const store = storePath(storeRoot, integrity);
  const tarball = contentPath(cache, integrity);
  const known = unpacking.get(store);
  if (known) return known;
  if (existsSync(store) || !existsSync(tarball)) return Promise.resolve();
  let done!: () => void;
  const settled = new Promise<void>((resolve) => (done = resolve));
  unpacking.set(store, settled);
  queued.push({
    job: { tarball, integrity, store, dest: null },
    done: () => {
      if (unpacking.get(store) === settled) unpacking.delete(store);
      done();
    },
  });
  pump();
  return settled;
}

function pump(): void {
  while (queued.length && (idleWorkers.length || aheadWorkers.length < Math.min(2, availableParallelism()))) {
    let worker = idleWorkers.pop();
    if (!worker) {
      const created = new Worker(new URL(import.meta.url), { workerData: { tag: WORKER_TAG } });
      created.unref();
      aheadWorkers.push(created);
      // A thread that fails leaves its job to the install (settled), and the others go on.
      const end = () => {
        // A thread that throws emits error and then exit: end once.
        const at = aheadWorkers.indexOf(created);
        if (at < 0) return;
        aheadWorkers.splice(at, 1);
        const i = idleWorkers.indexOf(created);
        if (i >= 0) idleWorkers.splice(i, 1);
        current.get(created)?.();
        current.delete(created);
        pump();
      };
      created.on('error', end);
      created.on('exit', end);
      created.on('message', () => {
        current.get(created)?.();
        current.delete(created);
        const next = queued.shift();
        if (next) return give(created, next);
        idleWorkers.push(created);
        // Ends once nothing is left to unpack ahead.
        setTimeout(() => {
          if (idleWorkers.includes(created) && !queued.length) void created.terminate();
        }, 1000).unref();
      });
      worker = created;
    }
    give(worker, queued.shift()!);
  }
}

/** The job each ahead thread is on: its settle. */
const current = new Map<Worker, () => void>();

function give(worker: Worker, { job, done }: { job: Job; done: () => void }): void {
  current.set(worker, done);
  worker.postMessage({ id: 0, job });
}

/**
 * Packages an install needs that are still waiting to be unpacked ahead: the install takes them
 * (on its own threads), and those it does not need are no longer unpacked.
 */
function takeQueued(): void {
  for (const { done } of queued.splice(0)) done();
}

function npm(args: string[], cwd: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(...npmCommand([...args, '--loglevel=error']), { cwd, stdio: 'ignore', env: { ...process.env, npm_config_update_notifier: 'false' } });
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? done() : fail(new Error(`npm ${args[0]} failed (exit ${code})`))));
  });
}

/** Runs the jobs on a few worker threads; `onPlaced` gets each job's index and result. */
async function runJobs(jobs: Job[], onPlaced: (index: number, placed: Placed) => void, threads = 4): Promise<void> {
  if (!jobs.length) return;
  const count = Math.max(1, Math.min(threads, availableParallelism(), jobs.length));
  const workers = Array.from({ length: count }, () => new Worker(new URL(import.meta.url), { workerData: { tag: WORKER_TAG } }));
  let next = 0;
  try {
    await Promise.all(
      workers.map(
        (worker) =>
          new Promise<void>((done, fail) => {
            const give = () => {
              if (next >= jobs.length) return done();
              const id = next++;
              worker.postMessage({ id, job: jobs[id] });
            };
            worker.on('message', (m: { id: number; placed?: Placed; error?: string }) => {
              if (m.error !== undefined) return fail(new Error(m.error));
              onPlaced(m.id, m.placed!);
              give();
            });
            worker.on('error', fail);
            give();
          }),
      ),
    );
  } finally {
    await Promise.all(workers.map((w) => w.terminate()));
  }
}

/** In a worker: unpacks the job's tarball into the store unless it is there, and links it into place. */
async function place(job: Job): Promise<Placed> {
  if (!existsSync(job.store)) await unpack(job);
  if (job.dest) linkTree(job.store, job.dest);
  try {
    return JSON.parse(readFileSync(join(job.store, 'package.json'), 'utf8')) as Placed;
  } catch {
    return {};
  }
}

/**
 * Unpacks a tarball into a new store directory, as pacote extracts it (see the module comment). It
 * streams: files are written as gunzip (on libuv's threads) produces them, and the tarball's hash
 * is checked against its integrity before the directory goes into the store.
 */
async function unpack(job: Job): Promise<void> {
  const { algorithm, base64 } = contentHash(job.integrity)!;
  const hash = createHash(algorithm);
  const tmp = `${job.store}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const reader = new TarReader();
  const sawNpmignore = new Set<string>();
  const made = new Set<string>();
  const write = (file: TarFile) => {
    let path = file.path;
    // npm pack treats a .gitignore as .npmignore when there is none; pacote renames it.
    if (basename(path) === '.npmignore') sawNpmignore.add(path);
    else if (basename(path) === '.gitignore') {
      const npmignore = posix.join(posix.dirname(path), '.npmignore');
      if (sawNpmignore.has(npmignore)) return;
      path = npmignore;
    }
    const abs = join(tmp, path);
    // The reader drops `..` and absolute names; a separator of this platform in a name (`\` on
    // Windows) must not lead out either.
    const inside = relative(tmp, abs);
    if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return;
    const parent = dirname(abs);
    if (!made.has(parent)) {
      // oxlint-disable-next-line sandburg/cache-key-digest -- a file of the tarball, in a new directory beside the entry its integrity names
      mkdirSync(parent, { recursive: true });
      made.add(parent);
    }
    // The process's umask applies, as when npm writes the file.
    // oxlint-disable-next-line sandburg/cache-key-digest -- a file of the tarball, in a new directory beside the entry its integrity names
    writeFileSync(abs, file.data, { mode: (file.mode | 0o666 | 0o600) & 0o7777 });
  };
  try {
    // 1 MB pieces: with the default 16 KB, Next.js's unpack took ~30% longer.
    const source = createReadStream(job.tarball, { highWaterMark: 1 << 20 });
    source.on('data', (chunk) => hash.update(chunk));
    await pipeline(source, createGunzip({ chunkSize: 1 << 20 }), async (chunks: AsyncIterable<Buffer>) => {
      for await (const chunk of chunks) for (const file of reader.push(chunk)) write(file);
    });
    if (hash.digest('base64') !== base64) throw new Error(`${job.tarball}: integrity mismatch`);
    mkdirSync(tmp, { recursive: true });
    try {
      renameSync(tmp, job.store);
    } catch (e) {
      // Another install unpacked it first.
      if (!existsSync(job.store)) throw e;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The process's umask (read once: process.umask() without an argument is deprecated). */
const umask = (() => {
  try {
    return process.umask();
  } catch {
    return 0o022;
  }
})();

/** Hard-links every file of a store directory into `dest` (copies where links cannot be made). */
export function linkTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name);
    const dst = join(to, entry.name);
    if (entry.isDirectory()) linkTree(src, dst);
    else {
      try {
        linkSync(src, dst);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw e;
        copyFileSync(src, dst);
      }
    }
  }
}

/** npm-normalize-package-bin: a package's bin as { name: path inside the package }. */
export function normalizeBin(pkg: Placed): Record<string, string> {
  let bin = pkg.bin;
  if (typeof bin === 'string') bin = pkg.name ? { [pkg.name]: bin } : undefined;
  else if (Array.isArray(bin)) bin = Object.fromEntries(bin.map((b) => [posix.basename(String(b)), b]));
  if (!bin || typeof bin !== 'object') return {};
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(bin as Record<string, unknown>)) {
    const name = posix.join('/', posix.basename(key.replace(/\\|:/g, '/'))).slice(1);
    if (typeof value !== 'string' || !name) continue;
    const target = posix.join('/', value.replace(/\\/g, '/')).slice(1);
    if (target) clean[name] = target;
  }
  return clean;
}

/**
 * bin-links' fixBin: a linked binary gets the executable mode and loses a CRLF after its #! line.
 * The store keeps the tarball's modes and bytes (other installs may not link that binary), so a file
 * this changes becomes the install's own copy.
 */
function fixBin(path: string): void {
  const mode = 0o777 & ~umask;
  const st = statSync(path);
  // oxlint-disable-next-line sandburg/no-write-in-place -- a directory: the store's are not linked, an install has its own
  if (!st.isFile()) return chmodSync(path, mode);
  const text = readFileSync(path, 'utf8');
  const crlf = /^#![^\n]+\r\n/.test(text.slice(0, 2048));
  if (!crlf && (st.mode & 0o7777) === mode) return;
  const body = crlf ? Buffer.from(text.replace(/^(#![^\n]+)\r\n/, '$1\n')) : readFileSync(path);
  rmSync(path);
  writeFileSync(path, body);
  chmodSync(path, mode);
}

/**
 * node_modules/.bin links, as bin-links makes them: each package's binaries in the .bin of the
 * node_modules it is in, by depth and then path (en collation), the first package wins a name, and
 * a binary whose file is missing is not linked.
 */
function linkBins(dir: string, placed: Map<string, Placed>): void {
  const collator = new Intl.Collator('en');
  const depth = (l: string) => l.split('/node_modules/').length;
  const locations = [...placed.keys()].sort((a, b) => depth(a) - depth(b) || collator.compare(join(dir, a), join(dir, b)));
  const seen = new Set<string>();
  for (const location of locations) {
    const path = join(dir, location);
    const scopeOrNm = dirname(path);
    const binDir = join(basename(scopeOrNm) === 'node_modules' ? scopeOrNm : dirname(scopeOrNm), '.bin');
    for (const [name, target] of Object.entries(normalizeBin(placed.get(location)!))) {
      const to = resolve(binDir, name);
      if (seen.has(to)) continue;
      const absFrom = resolve(path, target);
      try {
        lstatSync(absFrom);
      } catch {
        continue;
      }
      seen.add(to);
      mkdirSync(binDir, { recursive: true });
      symlinkSync(relative(dirname(to), absFrom), to, 'file');
      fixBin(absFrom);
    }
  }
}
