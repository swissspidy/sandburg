/**
 * Host-side dependency installation for the node runtime (ADR 0006).
 *
 * npm runs on the host with --ignore-scripts: it only resolves and downloads
 * files; no package code runs outside the browser. Installs are cached by a
 * key over the dependency declarations and lockfile, so batches share them.
 * The browser reads node_modules lazily through the host server, with
 * JavaScript pre-compiled for the runtime (ESM → CommonJS, async/await
 * lowered so AsyncLocalStorage works; see src/node-runtime/async-context.ts).
 */
import { spawn } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, statSync, type BigIntStats } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { access, cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import * as esbuild from 'esbuild';
import semver from 'semver';
import { hasTopLevelAwait, toAsyncModule } from './tla.ts';
import { collidesWithWrapper, ESM_DEFINE, renameCommonJsNames } from './esm-names.ts';
import { esmSourcefile, patchAsyncFunction, patchFunctionImport, patchInterop } from './interop.ts';
import { ESM_MARKER } from '../../node-runtime/names.ts';
import { contextAwaits, mayRewrite } from '../../node-runtime/await-context.ts';
import type { Project } from '../../types.ts';
import { parsePackageJson } from '../../framework.ts';
import { deferImports } from './deferred-imports.ts';
import { emnapiOverrides, emnapiToAlign, NEXT_SWC_WASM, SOURCE_PATCHES, WASM_BUILDS, wasiBindings, wasiPlacements, wasmBuildVersion } from './install-rules.ts';
import { Resolver } from './resolver.ts';
import { installFromLockfile, installedPackages, linkTree, npmConfig, sweepStore, unpackAhead, unpackHint, type InstalledPackage } from './package-store.ts';
import { assertRegistryLockfile, assertRegistryManifest, registryOrigins } from './spec-guard.ts';
import { writeSoon } from './file-writes.ts';
import { installsOffline, npmCommand } from './npm-cli.ts';

/**
 * A git binary that does not exist, so that npm cannot clone (and prepare, see spec-guard.ts) a git
 * dependency a registry package pulls in transitively. The project's own git and path dependencies are
 * refused before npm runs (assertRegistryManifest, assertRegistryLockfile); this is the second layer.
 */
const NO_GIT = '/nonexistent/sandburg-git-is-disabled';
/** --omit=optional drops native builds such as @next/swc-*; the runtime uses their wasm builds. */
const INSTALL_FLAGS = ['--ignore-scripts', '--no-audit', '--no-fund', '--omit=optional', '--loglevel=error', `--git=${NO_GIT}`];

/** Bump when the transform changes, so cached transforms are rebuilt. */
export const TRANSFORM_VERSION = 37;
/** Bump when what an install contains changes (e.g. WebAssembly bindings added), so installs are redone. */
export const LAYOUT_VERSION = 20;

export interface InstallInfo {
  key: string;
  dir: string;
  /** Resolved versions of direct dependencies (from node_modules/<name>/package.json). */
  resolved: Record<string, string>;
  lockfile: boolean;
  fromCache: boolean;
}

/** Path (relative to node_modules' parent) → size; directories are implied. */
export type FileIndex = Record<string, number>;

/**
 * The install cache shared by the adapters that install npm dependencies on the host (node, esbuild).
 * Its root is the process's, from the first use: every cache beside the installs (the store, side
 * installs, transforms, dev caches) is found from it, so sessions in one process share them even if
 * the working directory changes. What it keeps of an install is checked against the disk when the
 * install is asked for again (Installer.install).
 */
export function sharedInstaller(): Installer {
  return (shared ??= new Installer(resolve(process.env.SANDBURG_INSTALL_DIR ?? '.sandburg/installs')));
}
let shared: Installer | undefined;

/** A name for a temporary file no other write uses, even of the same file at the same time. */
export const tmpSuffix = () => `${process.pid}-${randomBytes(6).toString('hex')}`;

/**
 * What an install (or side install) writes to its .sandburg-complete when it is finished: when, its
 * layout, a random record id that no other install of the same key has (see recordOf), and `lends`
 * when npm resolved its tree itself, from no lockfile or pins of a project (see recordLends).
 */
const completeRecord = (lends = false) => `${new Date().toISOString()} layout ${LAYOUT_VERSION} record ${randomBytes(16).toString('hex')}${lends ? ' lends' : ''}\n`;

/** The layout an install's (or side install's) .sandburg-complete records, or null for none. */
export const recordLayout = (record: string): number | null => {
  const layout = /\blayout (\d+)\b/.exec(record)?.[1];
  return layout === undefined ? null : Number(layout);
};

/**
 * Whether an install's .sandburg-complete says its lockfile may start another install's resolution
 * (Installer.startFromClosest): npm resolved it itself, with no alias in its tree. One a project's
 * lockfile (or pnpm/yarn pins) seeded holds what that project chose, and one with an alias puts
 * another package at a name (`"ms": "npm:is-number@2.1.0"`, the project's or a dependency's), which
 * a later install wanting that name would keep: another project's install must never take either.
 * A record from before this was told (no `lends`) is not lent either.
 */
const recordLends = (record: string): boolean => /\blends\b/.test(record);

/** Whether a resolved lockfile has an entry whose package is not the one its location names (an `npm:` alias). */
function hasAlias(lock: { packages?: Record<string, { name?: unknown } | null> }): boolean {
  return Object.entries(lock.packages ?? {}).some(([loc, e]) => {
    if (loc === '' || !e || typeof e.name !== 'string') return false;
    const at = loc.lastIndexOf('node_modules/');
    return at === -1 || loc.slice(at + 'node_modules/'.length) !== e.name;
  });
}

/** The file system's reads of a record (recordOf); tests stand in their own. */
interface RecordReads {
  readFile: (file: string, encoding: 'utf8') => Promise<string>;
  stat: (file: string, options: { bigint: true }) => Promise<BigIntStats>;
}

/** An error that says the record is not there (its file, or a directory above it). */
const isGone = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException | null)?.code ?? '');

/**
 * The identity of an install's (or side install's) .sandburg-complete: null when it has none, or
 * undefined when it could not be told (EMFILE on a busy host, EACCES; see checkRecord). A new install
 * of the same key (after the directory was removed) has another. Its record id, read from the small
 * file, which no file system's inode reuse, coarse times or unstable file IDs change. A record written
 * before ids were (an older version's) is told by its stat instead, as BigInts. When the file cannot be
 * read, its stat only tells whether it is gone: its identity would never be the record id kept.
 */
export async function recordOf(dir: string, fs: RecordReads = { readFile, stat }): Promise<string | null | undefined> {
  const file = join(dir, '.sandburg-complete');
  let text: string | null = null;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (e) {
    if (isGone(e)) return null;
  }
  const id = text === null ? undefined : / record ([0-9a-f]{32})\b/.exec(text)?.[1];
  if (id) return `record:${id}`;
  try {
    const st = await fs.stat(file, { bigint: true });
    return text === null ? undefined : `stat:${recordIdentity(st)}`;
  } catch (e) {
    return isGone(e) ? null : undefined;
  }
}

/** An older record's identity from its stat (recordOf). */
export function recordIdentity(st: Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'birthtimeNs'>): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.birthtimeNs}`;
}

/** Stands for a finished install whose record was already gone when it was taken: matches no record, so the next ask checks again. */
const NO_RECORD = '';
/** Stands for a finished install whose record could not be told when it was taken: the next ask reads it again, and keeps it. */
const UNKNOWN_RECORD = '?';

/**
 * What a finished install (or side install) whose record was `known` does with the record read now:
 * used as it is when the record is the same or cannot be told now (a transient error is not a removal);
 * used and its record kept when it could not be told before; else forgotten and made again. Adopting
 * after an unknown record takes whichever finished install of the key is there by then (one another
 * process made again in between, from the same key, has the same dependencies): a removal after that
 * is seen.
 */
function checkRecord(known: string, now: string | null | undefined): 'keep' | 'adopt' | 'forget' {
  if (now === undefined || now === known) return 'keep';
  if (known === UNKNOWN_RECORD && now !== null) return 'adopt';
  return 'forget';
}

/** What a finished install's record taken at once (`now`) is kept as. */
const settledAs = (now: string | null | undefined): string => (now === undefined ? UNKNOWN_RECORD : (now ?? NO_RECORD));

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: unknown;
  sandburgPins?: unknown;
}

export class Installer {
  readonly root: string;
  private pending = new Map<string, Promise<InstallInfo>>();
  /** Keys of `pending` whose install finished, and its record's identity on disk (see install). */
  private settled = new Map<string, string>();
  /** Told the keys of installs found removed, to drop what they keep of them (see onForget). */
  private forgetters: ((key: string) => void)[] = [];
  private indexes = new Map<string, Promise<FileIndex>>();
  private combined = new Map<string, { dir: string; key: string }[]>();
  /** Transforms in progress, by content hash. */
  private transforming = new Map<string, Promise<Buffer>>();

  /** Unpacked packages, by integrity, that installs hard-link (package-store.ts). */
  private readonly store: string;
  /** npm's resolution, in a worker that keeps packuments between installs (resolver.ts). */
  private readonly resolver: Resolver;
  /** Where WebAssembly side installs are kept, and how they are made. */
  private readonly sides: Sides;
  /** Where newerBuilds is kept, beside the installs. */
  private readonly buildsFile: string;
  /** See newerBuilds; read once, then kept up to date by noteBuilds. */
  private builds: NewerBuilds | null = null;
  /** Installs whose builds this process has looked for newer ones of (noteBuilds). */
  private readonly buildsNoted = new Set<string>();

  constructor(root: string) {
    this.root = root;
    this.store = join(root, '..', 'store');
    this.resolver = new Resolver(root, ['--package-lock-only', ...INSTALL_FLAGS]);
    this.sides = { root: join(root, '..', 'side-installs'), store: this.store, resolver: this.resolver, recordOf: (dir) => this.recordOf(dir) };
    this.buildsFile = join(root, '..', 'wasm-builds.json');
    // As npm's resolution picks each package: it is unpacked, and what wasiBindingsFor and
    // wasmBuildsFor will ask about it (whether its napi-rs bindings have a WASI build, the
    // WebAssembly build that replaces it) is under way. Guesses: npm may pick another version.
    this.resolver.onPicked = ({ name, version, integrity, optionalDependencies }) => {
      unpackHint(integrity, this.store);
      for (const [binding, range] of Object.entries(wasiBindings(optionalDependencies).candidates)) void npmViewVersion(`${binding}@${range}`, this.resolver);
      const build = WASM_BUILDS.find((b) => b.name === name && b.applies(version));
      // An optional build may not exist: asked about only (wasmBuildsFor installs it if it does).
      if (build?.optional) void npmViewVersion(`${build.wasm}@${wasmBuildVersion(build, version)}`, this.resolver);
      else if (build) wasmBuild(this.sides, build, version, () => {}).catch(() => {});
    };
    void this.sweep();
  }

  /** Loads npm in the resolver's worker (see Resolver.warm), so that a first install does not wait for it. */
  prepare(): void {
    this.resolver.warm();
  }

  /**
   * Removes installs of an earlier layout (LAYOUT_VERSION) that have not changed for a day: their
   * keys are never asked for again.
   * An install records its layout in .sandburg-complete; one without the record is left alone.
   */
  private async sweep(): Promise<void> {
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      if (!/^[0-9a-f]{24}$/.test(name)) continue;
      const done = await readFile(join(this.root, name, '.sandburg-complete'), 'utf8').catch(() => '');
      const layout = recordLayout(done);
      // Made more than a day ago (its transforms are kept beside the installs, not in it: nothing
      // changes an install as it is used), so a Sandburg process still on that layout has had its time.
      const idle = Date.now() - ((await lstat(join(this.root, name)).catch(() => null))?.mtimeMs ?? Date.now()) > 24 * 3600_000;
      if (layout !== null && layout !== LAYOUT_VERSION && idle) await rm(join(this.root, name), { recursive: true, force: true }).catch(() => {});
    }
    await sweepSideInstalls(join(this.root, '..', 'side-installs'));
    await sweepStore(this.store);
  }

  /** The install of `project`'s dependencies plus `extra`: its key, npm's manifest and the lockfile. */
  private plan(project: Project, extra: Record<string, string>): { key: string; manifest: object; lock: string | null } {
    const pkg = project.packageJson ?? {};
    const lockFile = project.files['package-lock.json'];
    const lock = typeof lockFile === 'string' ? lockFile : null;
    const manifest = {
      name: 'sandburg-install',
      private: true,
      dependencies: { ...(pkg.dependencies as Record<string, string>), ...extra },
      devDependencies: pkg.devDependencies ?? {},
      overrides: pkg.overrides,
      // Which overrides pin a lockfile's versions (local-packages.ts): absent for every other install.
      ...(pkg.sandburgPins !== undefined && { sandburgPins: pkg.sandburgPins }),
    };
    // An optional WebAssembly build is the newest when an app is installed, and its install is used
    // from then on: a newer build seen since (noteBuilds) makes a new install, which has it. Only for
    // apps that depend on the package it builds themselves (Next.js apps do), so that other installs
    // keep their keys.
    const deps = { ...manifest.devDependencies, ...manifest.dependencies };
    const newer = WASM_BUILDS.filter((b) => b.optional && b.name in deps).flatMap((b) => {
      const seen = this.newerBuilds()[b.wasm];
      return seen && Object.keys(seen).length ? [[b.wasm, seen]] : [];
    });
    const key = createHash('sha256')
      .update(`layout:${LAYOUT_VERSION}\0`)
      .update(JSON.stringify(manifest))
      .update(lock ?? '')
      .update(newer.length ? `\0builds:${JSON.stringify(newer)}` : '')
      .digest('hex')
      .slice(0, 24);
    return { key, manifest, lock };
  }

  /**
   * Builds newer than an install had, by build and version of the package they build (wasm-builds.json):
   * `{ "@swissspidy/next-turbopack-wasi": { "16.5.0": "16.5.0-sandburg.4" } }`.
   */
  private newerBuilds(): NewerBuilds {
    if (!this.builds) {
      try {
        const read = JSON.parse(readFileSync(this.buildsFile, 'utf8')) as unknown;
        this.builds = read && typeof read === 'object' && !Array.isArray(read) ? (read as NewerBuilds) : {};
      } catch {
        this.builds = {};
      }
    }
    return this.builds;
  }

  /**
   * Notes a newer optional build than the one install `dir` has of each package it builds (a top-level
   * one: Next.js's), asking the registry as wasmBuildsFor does, so that the next install of an app
   * that depends on the package is a new one, with it (see plan). Once per install and process; a
   * failure leaves things as they are.
   */
  private async noteBuilds(key: string, dir: string): Promise<void> {
    if (this.buildsNoted.has(key)) return;
    this.buildsNoted.add(key);
    const version = async (path: string) => {
      try {
        return parsePackageJson<{ version?: string }>(await readFile(path, 'utf8')).version ?? null;
      } catch {
        return null;
      }
    };
    for (const build of WASM_BUILDS) {
      if (!build.optional) continue;
      const pkgDir = join(dir, 'node_modules', build.name);
      const pkgVersion = await version(join(pkgDir, 'package.json'));
      if (!pkgVersion || !build.applies(pkgVersion)) continue;
      // The project's own, which it runs (wasmBuildsFor).
      if (await version(join(dir, 'node_modules', build.wasm, 'package.json'))) continue;
      const have = await version(join(pkgDir, 'node_modules', build.wasm, 'package.json'));
      const newest = await npmViewVersion(`${build.wasm}@${wasmBuildVersion(build, pkgVersion)}`, this.resolver);
      if (!newest || newest === have || (have && semver.valid(newest) && semver.valid(have) && semver.lte(newest, have))) continue;
      if (this.newerBuilds()[build.wasm]?.[pkgVersion] === newest) continue;
      // What another process noted since this one read the file is kept.
      this.builds = null;
      const builds = this.newerBuilds();
      builds[build.wasm] = { ...builds[build.wasm], [pkgVersion]: newest };
      const tmp = `${this.buildsFile}.tmp-${tmpSuffix()}`;
      await writeFile(tmp, JSON.stringify(builds, null, 2));
      await rename(tmp, this.buildsFile).catch(() => rm(tmp, { force: true }));
    }
  }

  /** Whether `project`'s install (plus `extra`) is finished and cached. */
  installed(project: Project, extra: Record<string, string>): Promise<boolean> {
    return access(join(this.root, this.plan(project, extra).key, '.sandburg-complete')).then(() => true, () => false);
  }

  /** Installs `project`'s dependencies plus `extra` (name → spec) unless already cached. */
  async install(project: Project, extra: Record<string, string>, log: (line: string) => void): Promise<InstallInfo> {
    const { key, manifest, lock } = this.plan(project, extra);
    // Registry dependencies only: a git or directory dependency's prepare script runs on the host,
    // even with --ignore-scripts (see spec-guard.ts). Refused here, before npm or pacote sees it.
    assertRegistryManifest(manifest);
    if (lock !== null) assertRegistryLockfile(lock, registryOrigins((await npmConfig()).registries));
    let pending = this.pending.get(key);
    // A finished install is used while its record is the one it finished with (one stat): one removed
    // since (.sandburg cleared while the process kept running), or removed and made again by another
    // process, is forgotten, with what this process kept of it, and installed again.
    const known = this.settled.get(key);
    if (pending && known !== undefined) {
      const now = await this.recordOf(join(this.root, key));
      const check = checkRecord(known, now);
      if (check === 'adopt' && this.settled.get(key) === known) this.settled.set(key, now!);
      if (check === 'forget') {
        if (this.pending.get(key) === pending) this.forget(key);
        pending = this.pending.get(key);
      }
    }
    if (!pending) {
      // Its record is taken before anyone is answered, so that a removal after the answer is seen.
      const started: Promise<InstallInfo> = this.doInstall(key, manifest, lock, log).then(async (info) => {
        const record = await this.recordOf(info.dir);
        if (this.pending.get(key) === started) this.settled.set(key, settledAs(record));
        return info;
      });
      this.pending.set(key, (pending = started));
      started.catch(() => {
        if (this.pending.get(key) === started) this.pending.delete(key);
      });
    }
    // Meanwhile (it waits on the registry): whether a newer build than the install has came out.
    pending.then((info) => this.noteBuilds(key, info.dir)).catch(() => {});
    return pending;
  }

  /** The identity of the record of the install in `dir` (recordOf), as installs and side installs take it. */
  protected recordOf(dir: string): Promise<string | null | undefined> {
    return recordOf(dir);
  }

  /** `listener` is told the key of each install found removed (and of each combined key that has it), to drop what it keeps of it. */
  onForget(listener: (key: string) => void): void {
    this.forgetters.push(listener);
  }

  /** Drops what this process keeps of install `key` (found removed from disk), and of the combined keys that have it. */
  private forget(key: string): void {
    this.pending.delete(key);
    this.settled.delete(key);
    this.indexes.delete(key);
    // A combined key that has the install keeps its parts: a run still holding it is served from the
    // install as it is made again. What was kept under it is dropped (its listeners are told).
    const keys = [key];
    for (const [combined, parts] of this.combined) if (parts.some((p) => p.key === key)) keys.push(combined);
    for (const k of keys) this.indexes.delete(k);
    for (const [id, body] of this.memory) {
      if (!id.startsWith(`${key}\0`)) continue;
      this.memory.delete(id);
      this.memoryBytes -= body.length;
    }
    const dir = `${join(this.root, key)}\0`;
    for (const id of typeCache.keys()) if (id.startsWith(dir)) typeCache.delete(id);
    for (const k of keys) for (const listener of this.forgetters) listener(k);
  }

  private async doInstall(key: string, manifest: object, lock: string | null, log: (line: string) => void): Promise<InstallInfo> {
    const dir = join(this.root, key);
    const done = join(dir, '.sandburg-complete');
    const exists = await access(done).then(() => true, () => false);
    if (!exists) {
      const tmp = `${dir}.tmp-${tmpSuffix()}`;
      // What still writes into tmp when a step fails; waited for before tmp is removed.
      const writing: Promise<unknown>[] = [];
      try {
        await mkdir(tmp, { recursive: true });
        await writeFile(join(tmp, 'package.json'), JSON.stringify(manifest, null, 2));
        if (lock) await writeFile(join(tmp, 'package-lock.json'), lock);
        const base = await this.startFromClosest(manifest, tmp, lock !== null);
        if (base) log(`starting from install ${base.key}'s lockfile, which has ${base.shared} of the same dependencies`);
        // npm resolves the tree; the package store unpacks it (see package-store.ts), or npm does
        // when the lockfile has what the store does not handle.
        const flags = INSTALL_FLAGS;
        const m = manifest as Manifest;
        const ahead = unpackAhead(tmp, { ...m.devDependencies, ...m.dependencies }, this.store);
        writing.push(ahead);
        if (installsOffline() || !(await this.resolver.resolve(tmp, log))) await runNpm(['install', '--package-lock-only', ...flags], tmp, log);
        // The resolved tree holds only registry packages: a transitive git, directory, or
        // off-registry-host tarball dependency (a registry package may declare one) is refused before
        // anything is unpacked or the full npm install fetches it.
        // npm writes one even for a project without dependencies: none means nothing was checked.
        const resolvedLock = await readFile(join(tmp, 'package-lock.json'), 'utf8').catch(() => null);
        if (resolvedLock === null) throw new Error('npm resolved no package-lock.json; the install cannot be checked');
        assertRegistryLockfile(resolvedLock, registryOrigins((await npmConfig()).registries));
        // The WebAssembly bindings and builds the tree needs are installed (each in a directory of its
        // own, waiting on npm and the registry) while the tree is unpacked; they are put in place after.
        const packages = installedPackages(JSON.parse(resolvedLock));
        const sides = this.sides;
        const additions = Promise.all([wasiBindingsFor(tmp, sides, packages, log), wasmBuildsFor(tmp, sides, packages, log)]);
        additions.catch(() => {});
        writing.push(additions);
        if (!(await installFromLockfile(tmp, this.store, log))) await runNpm(['install', ...flags], tmp, log);
        await ahead;
        // npm creates no node_modules for a project without dependencies; the steps below read it.
        await mkdir(join(tmp, 'node_modules'), { recursive: true });
        // They change different directories: the bindings are new top-level packages, the builds go
        // inside the packages they replace.
        const [placeBindings, placeBuilds] = await additions;
        // All settled before a failure is thrown: the catch below removes tmp, which the others still write into.
        const placed = await Promise.allSettled([placeNextSwcWasm(tmp), placeBindings(), placeBuilds()]);
        const failed = placed.find((p) => p.status === 'rejected');
        if (failed) throw failed.reason;
        await writeBinIndex(tmp);
        // The index is written with the install (see loadIndex): this process walked it anyway.
        const index = walkIndex(tmp);
        await writeFile(join(tmp, INDEX_FILE), JSON.stringify(index));
        // Lent to later installs only when npm resolved it from no project's lockfile or pins, and the
        // lockfile it lends (as the install left it) has no alias (recordLends).
        const lent = await readFile(join(tmp, 'package-lock.json'), 'utf8').then((text) => JSON.parse(text) as Parameters<typeof hasAlias>[0], () => null);
        const lends = lock === null && (manifest as Manifest).sandburgPins === undefined && lent !== null && !hasAlias(lent);
        await writeFile(join(tmp, '.sandburg-complete'), completeRecord(lends));
        if (await settle(tmp, dir, done)) this.indexes.set(key, Promise.resolve(index));
      } catch (err) {
        // A failed install's directory is nobody's: sweep() only knows complete installs by their key.
        await Promise.allSettled(writing);
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }
    const resolved: Record<string, string> = {};
    for (const name of Object.keys((manifest as { dependencies: object }).dependencies)) {
      try {
        resolved[name] = parsePackageJson<{ version: string }>(await readFile(join(dir, 'node_modules', name, 'package.json'), 'utf8')).version;
      } catch {
        // not installed (e.g. optional); the runtime reports it on require
      }
    }
    return { key, dir, resolved, lockfile: lock !== null, fromCache: exists };
  }

  /**
   * Starts a new install's resolution from the lockfile of the finished install that shares most of
   * its dependencies, so that npm only resolves the difference and, as with the install cache
   * itself, versions that installs share stay the ones npm picked for the first. The packages
   * themselves come from the package store. Only an install npm resolved itself lends (recordLends).
   */
  protected async startFromClosest(manifest: Manifest, tmp: string, hasLock: boolean): Promise<{ key: string; shared: number } | null> {
    if (hasLock) return null;
    const wanted = { ...manifest.dependencies, ...manifest.devDependencies };
    const names = Object.keys(wanted);
    if (!names.length) return null;
    let best: { key: string; shared: number; time: number } | null = null;
    for (const key of await readdir(this.root).catch(() => [] as string[])) {
      if (!/^[0-9a-f]{24}$/.test(key)) continue;
      const done = await readFile(join(this.root, key, '.sandburg-complete'), 'utf8').catch(() => '');
      // Never a tree a project's lockfile or pins chose: that project would choose this one's packages.
      if (recordLayout(done) !== LAYOUT_VERSION || !recordLends(done)) continue;
      let other: Manifest;
      try {
        other = parsePackageJson<Manifest>(await readFile(join(this.root, key, 'package.json'), 'utf8'));
      } catch {
        continue;
      }
      if (JSON.stringify(ownOverrides(other)) !== JSON.stringify(ownOverrides(manifest))) continue;
      const theirs = { ...other.dependencies, ...other.devDependencies };
      const shared = names.filter((n) => sameSpec(theirs[n], wanted[n])).length;
      const time = Date.parse(done.split(' ')[0]) || 0;
      if (shared * 2 >= names.length && (!best || shared > best.shared || (shared === best.shared && time > best.time))) best = { key, shared, time };
    }
    if (!best) return null;
    try {
      await cp(join(this.root, best.key, 'package-lock.json'), join(tmp, 'package-lock.json'));
    } catch {
      return null;
    }
    return { key: best.key, shared: best.shared };
  }

  /**
   * Several installs seen as one project tree (a root package and client/, server/ packages): a key
   * whose index holds each install's files under its directory ("server/node_modules/express/…").
   */
  combine(parts: { dir: string; key: string }[]): string {
    const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
    this.combined.set(key, parts);
    return key;
  }

  /** The install and path within it that a (possibly combined) key's path refers to. */
  private locate(key: string, rel: string): { key: string; rel: string } | null {
    const parts = this.combined.get(key);
    if (!parts) return { key, rel };
    for (const { dir, key: k } of parts) {
      if (!dir) {
        if (rel.startsWith('node_modules/')) return { key: k, rel };
      } else if (rel.startsWith(`${dir}/node_modules/`)) return { key: k, rel: rel.slice(dir.length + 1) };
    }
    return null;
  }

  /** All files under node_modules (paths relative to the install dir, e.g. "node_modules/next/package.json"). */
  index(key: string): Promise<FileIndex> {
    let idx = this.indexes.get(key);
    if (!idx) {
      const parts = this.combined.get(key);
      const loading = parts
        ? Promise.all(parts.map(async ({ dir, key: k }) => Object.entries(await this.index(k)).map(([rel, size]) => [dir ? `${dir}/${rel}` : rel, size] as const))).then(
            (lists) => Object.fromEntries(lists.flat()),
          )
        : loadIndex(join(this.root, key));
      // A key with no install (any 24 hex digits can be asked for) is not remembered.
      loading.catch(() => {
        if (this.indexes.get(key) === loading) this.indexes.delete(key);
      });
      this.indexes.set(key, (idx = loading));
    }
    return idx;
  }

  /** A file's original bytes (what fs.readFileSync sees). */
  async raw(combinedKey: string, combinedRel: string): Promise<{ body: Buffer; type: string } | null> {
    const at = this.locate(combinedKey, combinedRel);
    if (!at) return null;
    const { key, rel } = at;
    if (!/^[0-9a-f]{24}$/.test(key) || rel.split('/').includes('..') || !rel.startsWith('node_modules/')) return null;
    const index = await this.index(key);
    if (!(rel in index)) return null;
    // Small files synchronously, as in file(); large ones (WebAssembly binaries) without blocking.
    const abs = join(this.root, key, rel);
    return { body: index[rel] <= SYNC_READ_MAX ? readFileSync(abs) : await readFile(abs), type: 'application/octet-stream' };
  }

  /**
   * A small file's original bytes, read synchronously (a few hundred of them for a read-ahead
   * answer: ~10 ms, where awaiting each read took ~60 ms), or null; only for paths in `index`, the
   * install's (as `raw` checks).
   */
  rawSync(combinedKey: string, combinedRel: string, index: FileIndex): Buffer | null {
    if (!(combinedRel in index)) return null;
    const at = this.locate(combinedKey, combinedRel);
    if (!at) return null;
    const { key, rel } = at;
    if (!/^[0-9a-f]{24}$/.test(key) || rel.split('/').includes('..') || !rel.startsWith('node_modules/')) return null;
    try {
      return readFileSync(join(this.root, key, rel));
    } catch {
      return null;
    }
  }

  /** A file for the browser: JavaScript is compiled for the runtime (and cached); everything else is raw. */
  async file(combinedKey: string, combinedRel: string): Promise<{ body: Buffer; type: string } | null> {
    const at = this.locate(combinedKey, combinedRel);
    if (!at) return null;
    const { key, rel } = at;
    if (!/^[0-9a-f]{24}$/.test(key) || rel.split('/').includes('..') || !rel.startsWith('node_modules/')) return null;
    const remembered = this.remember(`${key}\0${rel}`);
    if (remembered) return { body: remembered, type: 'text/javascript' };
    const index = await this.index(key);
    if (!(rel in index)) return null;
    const abs = join(this.root, key, rel);
    // A module without an extension (a bin script such as TypeScript 7's bin/tsc) is JavaScript, as
    // Node loads it: ESM in a "type": "module" package.
    if (!/\.(c|m)?js$/.test(rel) && /\.[^/.]+$/.test(rel)) return { body: await readFile(abs), type: 'application/octet-stream' };
    // Transforms are kept by content, not by install: every install with the same package version
    // shares them (a new app with next@16 does not transform Next.js again).
    // Read synchronously, as the transform's cache entry below: installed files and transforms are
    // small and just written (in the page cache), and a promise-based read (open, stat, read, close)
    // cost the host's main thread ~0.15 ms each, ~0.4 s of a cold Astro start.
    const source = readFileSync(abs, 'utf8');
    const esm = rel.endsWith('.mjs') || (!rel.endsWith('.cjs') && (await packageType(join(this.root, key), rel, index)) === 'module');
    const hash = createHash('sha256').update(`${esm ? 'esm' : 'cjs'}\0${rel}\0`).update(source).digest('hex');
    const cached = join(this.root, '..', 'transforms', `v${TRANSFORM_VERSION}`, hash.slice(0, 2), `${hash.slice(2)}.js`);
    // A transform in progress (the prefetcher's, see prefetch.ts, or another runtime's) is waited for.
    let pending = this.transforming.get(hash);
    if (!pending) {
      try {
        return { body: this.remember(`${key}\0${rel}`, readFileSync(cached))!, type: 'text/javascript' };
      } catch {
        // not transformed yet
      }
      pending = (async () => Buffer.from(await transformForRuntime(source, rel, esm)))();
      this.transforming.set(hash, pending);
      // Answered once transformed; it stays in progress (for other requests) until it is on disk.
      void pending
        .then((body) => this.persist(cached, body))
        .catch(() => {})
        .finally(() => this.transforming.delete(hash));
    }
    return { body: this.remember(`${key}\0${rel}`, await pending)!, type: 'text/javascript' };
  }

  /** A transform of an install's file this process has in memory (see remember), or undefined. */
  remembered(key: string, rel: string): Buffer | undefined {
    const at = this.locate(key, rel);
    return at ? this.memory.get(`${at.key}\0${at.rel}`) : undefined;
  }

  /** Kept on disk; a transform that could not be written is done again by a later process. */
  private async persist(file: string, body: Buffer): Promise<void> {
    await writeSoon(file, body);
  }

  /**
   * Transformed files served lately, by install and path (an install does not change once made). A
   * hit skips reading the file, hashing it and reading its transform: 0.02 ms instead of 1.2 ms, and
   * ~5 ms while the host is busy, for each of the ~1,300 requests of a next dev that starts without
   * a preload bundle.
   */
  private memory = new Map<string, Buffer>();
  private memoryBytes = 0;

  /** The remembered transform of `id` (or remembers `body`), least recently used out first. */
  private remember(id: string, body?: Buffer): Buffer | undefined {
    const known = this.memory.get(id);
    if (known) {
      this.memory.delete(id);
      this.memory.set(id, known);
      return known;
    }
    if (!body) return undefined;
    this.memory.set(id, body);
    this.memoryBytes += body.length;
    for (const [old, b] of this.memory) {
      if (this.memoryBytes <= MEMORY_MAX) break;
      this.memory.delete(old);
      this.memoryBytes -= b.length;
    }
    return body;
  }
}

/** Installed files up to this size are read synchronously (see Installer.file). */
const SYNC_READ_MAX = 1 << 20;

/** Bytes of transforms kept in memory (Installer.remember). */
const MEMORY_MAX = 256 << 20;

/**
 * Compiles a module for the browser runtime. ESM becomes CommonJS (the loader
 * is CommonJS, like Node's require()); async generators are lowered to
 * generator-based code, whose awaits go through Promise.then, which the runtime
 * patches to carry AsyncLocalStorage context, and the awaits of async functions
 * restore that context themselves (await-context.ts).
 */
export async function transformForRuntime(source: string, path: string, esm: boolean): Promise<string> {
  for (const patch of SOURCE_PATCHES) if (patch.file.test(path)) source = source.replace(patch.from, patch.to);
  if (esm) source = source.replace(/^#!.*/, '');
  source = patchFunctionImport(patchAsyncFunction(source));
  // Code from an ES module is marked: the loader resolves its requests with import conditions.
  const mark = (code: string) => patchInterop(esm ? `${ESM_MARKER}\n${code}` : code);
  // A declaration of a CommonJS name that esbuild does not rename (see esm-names.ts): renamed first.
  // Awaits that cannot be rewritten to carry the async context: their async functions lowered instead.
  const convert = async (code: string, lowerAsync = false, renamed = false): Promise<string> => {
    const out = (await esbuild.transform(code, TRANSFORM_OPTIONS(path, esm, lowerAsync))).code;
    const collided = !renamed && esm && collidesWithWrapper(out);
    const input = collided ? renameCommonJsNames(code) : code;
    const cjs = collided ? (await esbuild.transform(input, TRANSFORM_OPTIONS(path, esm, lowerAsync))).code : out;
    const done = esm ? deferImports(cjs, path) : cjs;
    return lowerAsync ? done : (contextAwaits(done) ?? convert(input, true, collided || renamed));
  };
  try {
    return mark(await convert(source, !mayRewrite(source)));
  } catch {
    // Top-level await (e.g. vite/bin/vite.js): an async module (see tla.ts).
    if (esm && hasTopLevelAwait(source)) {
      try {
        const asyncSource = toAsyncModule(source);
        return mark(await convert(asyncSource, !mayRewrite(asyncSource)));
      } catch {
        // fall through
      }
    }
    // Syntax esbuild cannot lower (rare): run it as is; AsyncLocalStorage may lose context there.
    return source;
  }
}

const TRANSFORM_OPTIONS = (path: string, esm: boolean, lowerAsync: boolean): esbuild.TransformOptions => ({
  loader: 'js',
  format: esm ? 'cjs' : undefined,
  sourcefile: esm ? esmSourcefile(path) : path,
  target: 'es2022',
  // import() goes through the runtime's loader (require), like everything else. Async functions stay
  // native (their awaits rewritten: await-context.ts) unless lowerAsync.
  supported: { ...(lowerAsync ? { 'async-await': false } : {}), 'async-generator': false, 'for-await': false, 'dynamic-import': false },
  define: esm ? ESM_DEFINE : undefined,
  logLevel: 'silent',
});

/** By directory (absolute): the "type" of the nearest package.json, found or being found. */
const typeCache = new Map<string, Promise<'module' | 'commonjs'>>();

/**
 * "type" of the nearest package.json, as Node decides a .js file's format. Only the package.json
 * files the install's index has are read (looking for absent ones was ~0.5 s of the host's 5.5 s
 * in a cold next dev start), once per directory.
 */
function packageType(installDir: string, rel: string, index: FileIndex): Promise<'module' | 'commonjs'> {
  const dir = rel.slice(0, Math.max(rel.lastIndexOf('/'), 0));
  const id = `${installDir}\0${dir}`;
  let type = typeCache.get(id);
  if (!type) {
    type = (async () => {
      if (!dir) return 'commonjs';
      if (`${dir}/package.json` in index) {
        try {
          return parsePackageJson<{ type?: string }>(await readFile(join(installDir, dir, 'package.json'), 'utf8')).type === 'module' ? 'module' : 'commonjs';
        } catch {
          // unreadable: keep walking up, as before
        }
      }
      return packageType(installDir, dir, index);
    })();
    // oxlint-disable-next-line sandburg/cache-key-digest -- installDir is the install's, named by its lockfile's digest
    typeCache.set(id, type);
  }
  return type;
}

/**
 * Next.js looks for its SWC WebAssembly build in next/wasm/@next/swc-wasm-nodejs
 * (where its own on-demand download would extract it). Put the installed copy there.
 */
/**
 * npm overrides that give each binding of a side install the emnapi its runtime needs
 * (emnapiToAlign, install-rules.ts), scoped to that binding: the bindings of one install pin
 * different ones (rolldown 2.0.0-alpha.5, satteri 1.11.1). null: none needs one.
 */
export async function sideEmnapiOverrides(side: string, bindings: string[]): Promise<Record<string, Record<string, string>> | null> {
  const nm = join(side, 'node_modules');
  const manifest = (dir: string) => readFile(join(dir, 'package.json'), 'utf8').then((t) => parsePackageJson<{ version?: string; peerDependencies?: Record<string, string> }>(t), () => null);
  // What a binding resolves: nested in it, else at the top.
  const resolved = async (binding: string, name: string) => (await manifest(join(nm, binding, 'node_modules', name))) ?? (await manifest(join(nm, name)));
  const overrides: Record<string, Record<string, string>> = {};
  for (const binding of bindings) {
    const runtime = await resolved(binding, '@napi-rs/wasm-runtime');
    if (!runtime) continue;
    const core = await resolved(binding, '@emnapi/core');
    const emnapi = emnapiToAlign([{ peer: runtime.peerDependencies?.['@emnapi/core'], core: core?.version }]);
    if (emnapi) overrides[binding] = emnapiOverrides(emnapi);
  }
  return Object.keys(overrides).length ? overrides : null;
}

/**
 * napi-rs packages (rolldown, the Astro compiler, oxc, …) list a `*-wasm32-wasi` build among their
 * optional dependencies; npm skips it on this platform (cpu: wasm32). The runtime loads those builds
 * through node:wasi, so they are installed here, with their own dependencies (@napi-rs/wasm-runtime,
 * @emnapi/*), next to the native-only packages npm chose.
 */
async function wasiBindingsFor(dir: string, sides: Sides, packages: InstalledPackage[], log: (line: string) => void): Promise<() => Promise<void>> {
  const nm = join(dir, 'node_modules');
  const wanted: Record<string, string> = {};
  const candidates: Record<string, string> = {};
  const top = new Set<string>();
  for (const p of packages) {
    const name = p.location.slice('node_modules/'.length);
    if (!/^(@[^/]+\/)?[^/]+$/.test(name)) continue;
    top.add(name);
    Object.assign(candidates, wasiBindings(p.optionalDependencies).candidates);
  }
  // The listed bindings: at the top, and inside a nested copy of a package that lists another version
  // than the top's (wasiPlacements).
  const nested: { location: string; name: string; range: string }[] = [];
  for (const [location, range] of wasiPlacements(packages, new Set(packages.map((p) => p.location)))) {
    const name = location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (location === `node_modules/${name}`) wanted[name] = range;
    else nested.push({ location, name, range });
  }
  // --force: these packages declare cpu "wasm32"; nothing is run (--ignore-scripts).
  const flags = ['--force', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'];
  const manifest = (bindings: [string, string][], overrides?: Record<string, Record<string, string>>) => ({ name: 'sandburg-wasi', private: true, dependencies: Object.fromEntries(bindings), ...(overrides && { overrides }) });
  // The runtime napi-rs bindings load through may need another emnapi than they pin (emnapiToAlign).
  const install = async (bindings: [string, string][]) => {
    const side = await sideInstall(sides, manifest(bindings), flags, log);
    const overrides = await sideEmnapiOverrides(side, bindings.map(([name]) => name));
    if (!overrides) return side;
    log(`WebAssembly builds: ${Object.entries(overrides).map(([binding, o]) => `${binding} with @emnapi/core ${o['@emnapi/core']}`).join(', ')}, as @napi-rs/wasm-runtime needs`);
    return sideInstall(sides, manifest(bindings, overrides), flags, log);
  };
  // The listed bindings are installed while npm view looks for the others. Most of those do not
  // exist; when one does, all are installed together, as one tree.
  const listed = Object.entries(wanted).filter(([name]) => !top.has(name));
  const early = listed.length ? install(listed) : null;
  early?.catch(() => {});
  // A nested one, each version on its own (one tree cannot have two versions of a package at its top).
  const nestedSides = new Map<string, Promise<string>>();
  for (const { name, range } of nested) if (!nestedSides.has(`${name}@${range}`)) nestedSides.set(`${name}@${range}`, install([[name, range]]));
  for (const side of nestedSides.values()) side.catch(() => {});
  /** A side install's binding at `to`, with its dependencies (napi-rs's runtime, emnapi) inside it, except `skip`. */
  const placeBinding = async (side: string, binding: string, to: string, skip: (dep: string) => boolean) => {
    const sideNm = join(side, 'node_modules');
    if (!existsSyncSafe(join(sideNm, binding, 'package.json'))) return false;
    await rm(to, { recursive: true, force: true });
    await place(join(sideNm, binding), to);
    for (const entry of await readdir(sideNm, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const deps = entry.name.startsWith('@') ? (await readdir(join(sideNm, entry.name))).map((sub) => `${entry.name}/${sub}`) : [entry.name];
      for (const dep of deps) {
        if (dep === binding || skip(dep)) continue;
        const into = join(to, 'node_modules', dep);
        if (!existsSyncSafe(join(into, 'package.json'))) await place(join(sideNm, dep), into);
      }
    }
    return true;
  };
  const placeNested = async () => {
    for (const { location, name, range } of nested) {
      if (await placeBinding(await nestedSides.get(`${name}@${range}`)!, name, join(dir, location), () => false)) log(`added WebAssembly build ${name} ${range} for ${location.slice(0, -name.length - '/node_modules/'.length)}`);
    }
  };
  const checks = await Promise.all(
    Object.entries(candidates)
      .filter(([name]) => !(name in wanted))
      .map(async ([name, range]) => ((await npmViewVersion(`${name}@${range}`, sides.resolver)) ? ([name, range] as const) : null)),
  );
  const hits = checks.filter((hit) => hit !== null);
  for (const hit of hits) wanted[hit[0]] = hit[1];
  const missing = Object.entries(wanted).filter(([name]) => !top.has(name));
  await Promise.all(nestedSides.values());
  if (!missing.length) return placeNested;
  let side: string;
  if (early && !hits.length) side = await early;
  else side = await install(missing);
  return async () => {
    // Each binding goes to the top level with its dependencies (napi-rs's wasm runtime, emnapi) nested
    // inside it, so versions the project already has elsewhere cannot shadow the ones it was built with.
    for (const [binding] of missing) await placeBinding(side, binding, join(nm, binding), (dep) => dep in wanted);
    log(`added WebAssembly builds: ${missing.map(([n]) => n).join(', ')}`);
    await placeNested();
  };
}

/**
 * Side installs of another layout, and ones a process left unfinished (*.tmp-*), once a day old (as
 * installs are swept): their packages' store entries are freed with them (sweepStore).
 */
async function sweepSideInstalls(root: string): Promise<void> {
  const day = Date.now() - 24 * 3600_000;
  for (const name of await readdir(root).catch(() => [] as string[])) {
    const dir = join(root, name);
    const done = await readFile(join(dir, '.sandburg-complete'), 'utf8').catch(() => null);
    // Side installs from before the layout was recorded are of an older layout too.
    const stale = name.includes('.tmp-') || (done !== null && recordLayout(done) !== LAYOUT_VERSION);
    const st = await lstat(dir).catch(() => null);
    if (st && stale && st.mtimeMs < day) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * A side install (a WebAssembly build or binding with its dependencies, which installs copy into
 * place): npm installs each package.json once, as with installs themselves (the versions npm picks
 * first stay), so every Vite app does not pay ~1 s of npm for the same lightningcss-wasm.
 */
export function sideInstall(sides: Sides, manifest: object, flags: string[], log: (line: string) => void): Promise<string> {
  const root = sides.root;
  const key = createHash('sha256').update(`layout:${LAYOUT_VERSION}\0`).update(JSON.stringify([manifest, flags])).digest('hex').slice(0, 24);
  // By directory: Installers on other roots (tests, another SANDBURG_INSTALL_DIR) have their own.
  const id = join(root, key);
  let pending = sideInstalls.get(id);
  // A finished side install removed since, or made again (as installs, see Installer.install), is installed again.
  const record = sideDone.get(id);
  if (pending && record !== undefined) {
    const known = pending;
    return sides.recordOf(id).then((now) => {
      const check = checkRecord(record, now);
      if (check === 'adopt' && sideDone.get(id) === record) sideDone.set(id, now!);
      if (check !== 'forget') return known;
      if (sideInstalls.get(id) === known) {
        sideInstalls.delete(id);
        sideDone.delete(id);
      }
      return sideInstall(sides, manifest, flags, log);
    });
  }
  if (!pending) {
    pending = (async () => {
      const dir = join(root, key);
      if (await access(join(dir, '.sandburg-complete')).then(() => true, () => false)) return dir;
      const tmp = `${dir}.tmp-${tmpSuffix()}`;
      await mkdir(tmp, { recursive: true });
      try {
        await writeFile(join(tmp, 'package.json'), JSON.stringify(manifest));
        // As an install: npm resolves (in the resolver's worker, beside others: these are small), the
        // store unpacks; npm installs what the store does not handle.
        const force = flags.includes('--force');
        const legacyPeerDeps = flags.includes('--legacy-peer-deps');
        const npmFlags = flags.some((f) => f.startsWith('--git=')) ? flags : [...flags, `--git=${NO_GIT}`];
        if (installsOffline() || !(await sides.resolver.resolve(tmp, log, { force, legacyPeerDeps, small: true }))) await runNpm(['install', '--package-lock-only', ...npmFlags], tmp, log);
        // Registry packages only, as an install's tree (doInstall): a binding's own dependencies are
        // nobody's choice, and a git or directory one would run its prepare script on the host.
        const resolvedLock = await readFile(join(tmp, 'package-lock.json'), 'utf8').catch(() => null);
        if (resolvedLock === null) throw new Error('npm resolved no package-lock.json; the side install cannot be checked');
        assertRegistryLockfile(resolvedLock, registryOrigins((await npmConfig()).registries));
        if (!(await installFromLockfile(tmp, sides.store, log, false))) {
          // From its package.json alone, as before: npm installing from a lockfile skips its libc
          // check for optional packages (sass's @parcel/watcher-linux-x64-musl would come along).
          await rm(join(tmp, 'package-lock.json'), { force: true });
          await runNpm(['install', ...npmFlags], tmp, log);
        }
        await mkdir(join(tmp, 'node_modules'), { recursive: true });
        await writeFile(join(tmp, '.sandburg-complete'), completeRecord());
        // Another process may have finished the same side install first.
        await settle(tmp, dir, join(dir, '.sandburg-complete'));
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
      return dir;
    })().then(async (dir) => {
      // Taken before anyone is answered, as an install's record (Installer.install).
      const done = await sides.recordOf(dir);
      if (sideInstalls.get(id) === started) sideDone.set(id, settledAs(done));
      return dir;
    });
    const started = pending;
    sideInstalls.set(id, started);
    started.catch(() => {
      if (sideInstalls.get(id) === started) sideInstalls.delete(id);
    });
  }
  return pending;
}
/** Newer optional WebAssembly builds than installs had: build → version of the package it builds → build's version. */
type NewerBuilds = Record<string, Record<string, string>>;

/** Side installs made or being made, by directory. */
const sideInstalls = new Map<string, Promise<string>>();
/** Directories of `sideInstalls` whose side install finished, and its record's identity (recordOf). */
const sideDone = new Map<string, string>();

/** Where side installs are kept, and how they are made. */
export interface Sides {
  root: string;
  store: string;
  resolver: Resolver;
  /** How a finished side install's record is taken (recordOf; the Installer's). */
  recordOf: (dir: string) => Promise<string | null | undefined>;
}

/**
 * Whether a package version exists on the registry (npm view). Asked once per process: a Next.js app
 * and its seed both ask for @next/swc-wasm32-wasi (which does not exist), ~0.5 s each.
 */
function npmViewVersion(spec: string, resolver: Resolver): Promise<string | null> {
  let version = viewed.get(spec);
  if (!version) {
    // Offline, npm answers from its cache alone, and what it does not know then is asked again online.
    if (installsOffline()) return npmView(spec);
    version = resolver.view(spec).then((v) => (v === undefined ? npmView(spec) : v));
    viewed.set(spec, version);
  }
  return version;
}
const viewed = new Map<string, Promise<string | null>>();

function npmView(spec: string): Promise<string | null> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(...npmCommand(['view', spec, 'version', '--json', ...(installsOffline() ? ['--offline'] : [])]), { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      // No npm (npmCommand): as when it fails to start.
      return resolve(null);
    }
    let out = '';
    child.stdout.on('data', (b: Buffer) => (out += b.toString()));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? viewedVersion(out) : null));
  });
}

/**
 * The version `npm view <spec> version --json` printed: a JSON string for one match, an array for a
 * range several versions match (the newest of them), or null.
 */
export function viewedVersion(out: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch {
    return null;
  }
  const versions = (Array.isArray(parsed) ? parsed : [parsed]).filter((v): v is string => typeof v === 'string' && semver.valid(v) !== null);
  return semver.rsort(versions)[0] ?? null;
}

function existsSyncSafe(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The side install of a package's WebAssembly build (one per build and version: see sideInstall).
 * Without its peers: the build goes inside the package it replaces, whose install has them. With them,
 * @swissspidy/next-turbopack-wasi's side install was all of Next.js, React and sharp (its optional
 * builds sent it to npm's CLI): ~11 s of a cold Next.js install.
 */
function wasmBuild(sides: Sides, build: (typeof WASM_BUILDS)[number], version: string, log: (line: string) => void, exact?: string): Promise<string> {
  // An optional build by the version the registry named (exact): a side install of its range would be
  // the one made first, an older build, from then on.
  const dependencies = { [build.wasm]: exact ?? wasmBuildVersion(build, version) };
  return sideInstall(sides, { name: 'sandburg-wasm-build', private: true, dependencies }, ['--ignore-scripts', '--legacy-peer-deps', '--no-audit', '--no-fund', '--loglevel=error'], log);
}

async function wasmBuildsFor(dir: string, sideRoot: Sides, packages: InstalledPackage[], log: (line: string) => void): Promise<() => Promise<void>> {
  const at = new Set(packages.map((p) => p.location));
  const found: { dir: string; version: string; build: (typeof WASM_BUILDS)[number]; side: Promise<string | null> | null }[] = [];
  const sides = new Map<string, Promise<string | null>>();
  for (const { location, version } of packages) {
    // Packages up to four node_modules deep.
    if (location.split('node_modules/').length > 6) continue;
    const build = WASM_BUILDS.find((b) => location === `node_modules/${b.name}` || location.endsWith(`/node_modules/${b.name}`));
    if (!build || !build.applies(version)) continue;
    let side: Promise<string | null> | null = null;
    // An optional build the project installs itself (at the top) is the one it runs.
    if (build.optional && at.has(`node_modules/${build.wasm}`)) continue;
    if (!at.has(`${location}/node_modules/${build.wasm}`)) {
      const spec = `${build.wasm}@${wasmBuildVersion(build, version)}`;
      // One the registry does not have (or cannot be asked about, offline): the package stays as it is.
      const exact = build.optional ? await npmViewVersion(spec, sideRoot.resolver) : undefined;
      if (build.optional && !exact) continue;
      side = sides.get(spec) ?? null;
      if (!side) {
        side = wasmBuild(sideRoot, build, version, log, exact ?? undefined);
        // An optional build that fails to install (the registry named it, but its tarball cannot be
        // fetched: offline with only its metadata cached) leaves the package as it is, as one the
        // registry does not have.
        if (build.optional) {
          side = side.catch((e: unknown) => {
            log(`${build.name} ${version}: ${build.wasm} could not be installed (${e instanceof Error ? e.message.split('\n')[0] : String(e)}); left as it is`);
            return null;
          });
        }
        sides.set(spec, side);
      }
    }
    found.push({ dir: join(dir, location), version, build, side });
  }
  await Promise.all(sides.values());
  return async () => {
    for (const { dir: pkgDir, version, build, side } of found) {
      if (build.file && !existsSyncSafe(join(pkgDir, build.file))) continue;
      const target = join(pkgDir, 'node_modules', build.wasm);
      const sideDir = side && (await side);
      if (side && !sideDir) continue;
      if (sideDir && !existsSyncSafe(join(target, 'package.json'))) {
        const sideNm = join(sideDir, 'node_modules');
        await place(join(sideNm, build.wasm), target);
        // Its own dependencies (lightningcss-wasm's napi-wasm) go inside it.
        for (const entry of await readdir(sideNm, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const names = entry.name.startsWith('@') ? (await readdir(join(sideNm, entry.name))).map((n) => `${entry.name}/${n}`) : [entry.name];
          for (const dep of names) if (dep !== build.wasm) await place(join(sideNm, dep), join(target, 'node_modules', dep));
        }
      }
      if (build.file && build.shim) await replaceFile(join(pkgDir, build.file), build.shim);
      for (const [file, shim] of Object.entries(build.also ?? {})) await replaceFile(join(pkgDir, file), shim);
      log(`${build.name} ${version}: using ${build.wasm}`);
    }
  };
}

/**
 * Puts a finished install (`tmp`, with its `.sandburg-complete`) in place at `dir`. Another process
 * on the same .sandburg/ (or another Installer) may have finished the same install first: its
 * directory stays, as runs may be reading from it, and this one goes. Replacing it (as an earlier
 * version did, removing it first) pulled the files from under those runs. Only a directory without
 * the record (left by an older version) is replaced.
 */
async function settle(tmp: string, dir: string, done: string): Promise<boolean> {
  const complete = () => access(done).then(() => true, () => false);
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(tmp, dir);
      return true;
    } catch (err) {
      if (await complete()) {
        await rm(tmp, { recursive: true, force: true });
        return false;
      }
      if (attempt) throw err;
      await rm(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Writes a file as a new file: an install may share files with another through hard links (see
 * Installer.startFromClosest), and writing into one would change both.
 */
export async function replaceFile(path: string, content: string | Buffer): Promise<void> {
  await rm(path, { force: true });
  await writeFile(path, content);
}

/**
 * node_modules/.sandburg-bins.json: each package binary (node_modules/.bin/<name>) and the script it
 * runs, relative to the install directory. The runtime's shell resolves commands with it.
 */
async function writeBinIndex(dir: string): Promise<void> {
  const nm = join(dir, 'node_modules');
  const binDir = join(nm, '.bin');
  const bins: Record<string, string> = {};
  const names = await readdir(binDir).catch(() => [] as string[]);
  for (const name of names) {
    try {
      const target = await readlink(join(binDir, name));
      bins[name] = relative(dir, resolve(binDir, target)).split(sep).join('/');
    } catch {
      // not a link (e.g. Windows npm .cmd/.ps1 shims)
    }
  }
  // On Windows when npm falls back to writing .cmd/.ps1 shims instead of symlinks, recover the
  // binary targets from top-level packages' package.json `bin` fields (in en collation order).
  if (names.length && !Object.keys(bins).length) {
    const pkgs: string[] = [];
    for (const entry of await readdir(nm, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (entry.name.startsWith('@')) {
        for (const sub of await readdir(join(nm, entry.name), { withFileTypes: true }).catch(() => [])) {
          if (sub.isDirectory()) pkgs.push(`${entry.name}/${sub.name}`);
        }
      } else pkgs.push(entry.name);
    }
    const collator = new Intl.Collator('en');
    pkgs.sort((a, b) => collator.compare(a, b));
    for (const pkg of pkgs) {
      let parsed: { name?: unknown; bin?: unknown };
      try {
        parsed = parsePackageJson<{ name?: unknown; bin?: unknown }>(await readFile(join(nm, pkg, 'package.json'), 'utf8'));
      } catch {
        continue;
      }
      if (!parsed.bin) continue;
      const pkgName = typeof parsed.name === 'string' ? parsed.name : pkg;
      const entries = typeof parsed.bin === 'string' ? { [pkgName.split('/').pop()!]: parsed.bin } : typeof parsed.bin === 'object' ? (parsed.bin as Record<string, unknown>) : {};
      for (const [rawName, rawTarget] of Object.entries(entries)) {
        if (typeof rawTarget !== 'string') continue;
        const bin = rawName.replace(/^\/+/, '');
        const clean = rawTarget.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
        if (!bin || bin.includes('/') || bin.includes('..') || !clean || clean.split('/').includes('..')) continue;
        if (!(bin in bins) && existsSyncSafe(join(nm, pkg, clean))) bins[bin] = `node_modules/${pkg}/${clean}`;
      }
    }
  }
  await replaceFile(join(nm, '.sandburg-bins.json'), JSON.stringify(bins));
}

async function placeNextSwcWasm(dir: string): Promise<void> {
  const from = join(dir, NEXT_SWC_WASM.from);
  const next = join(dir, 'node_modules', 'next');
  if (!(await access(from).then(() => true, () => false)) || !(await access(next).then(() => true, () => false))) return;
  const to = join(dir, NEXT_SWC_WASM.to);
  await rm(to, { recursive: true, force: true });
  await place(from, to);
}

/**
 * A package directory of a side install (or of this install) put in place: its files hard-linked,
 * as the store links them (a copy each was ~0.5 s of an Astro app's install), or copied where that
 * fails. Installs replace their files, never write them in place (replaceFile), so links are safe.
 */
async function place(from: string, to: string): Promise<void> {
  try {
    linkTree(from, to);
  } catch {
    await rm(to, { recursive: true, force: true });
    await cp(from, to, { recursive: true });
  }
}

/**
 * An install's index, as written beside its node_modules when it was made (or by the first process
 * that walked it, for an install made before indexes were written): ~5 ms to read for the 12,500
 * files of a Next.js install, where walking them took the host's main thread 50-150 ms, once per
 * install and process (a CLI batch walked each of its installs again; a single CLI run waited for
 * it). An install does not change once made (installs replace their files, never write them in
 * place), so the index stays true. One that is not an object of node_modules paths and sizes is
 * walked again.
 */
async function loadIndex(dir: string): Promise<FileIndex> {
  const file = join(dir, INDEX_FILE);
  const saved = await readFile(file, 'utf8')
    .then((t) => JSON.parse(t) as unknown)
    .catch(() => null);
  if (isIndex(saved)) return saved;
  const index = walkIndex(dir);
  // Kept for later processes, for a finished install only (written as other caches are: whole, by rename).
  if (await access(join(dir, '.sandburg-complete')).then(() => true, () => false)) {
    const tmp = `${file}.${tmpSuffix()}.tmp`;
    await writeFile(tmp, JSON.stringify(index))
      .then(() => rename(tmp, file))
      .catch(() => rm(tmp, { force: true }));
  }
  return index;
}

const INDEX_FILE = '.sandburg-index.json';
const DOTDOT = /\/\.\.(?:\/|$)/;

function isIndex(value: unknown): value is FileIndex {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  for (const [rel, size] of Object.entries(value)) {
    // A `..` segment (paths start with node_modules/, so only after a slash): splitting each of a
    // Next.js install's 12,500 paths took ~10 ms.
    if (typeof size !== 'number' || !rel.startsWith('node_modules/') || DOTDOT.test(rel)) return false;
  }
  return true;
}

/** The files under an install's node_modules (paths relative to `dir`) and their sizes. */
function walkIndex(dir: string): FileIndex {
  const index: FileIndex = {};
  // Synchronous: 0.1-0.2 s for the 10,500 files of a Next.js install, where awaiting each lstat took
  // 1.1-1.3 s (0.6 s with each directory's entries side by side).
  function walk(abs: string): void {
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === '.bin' || entry.name === '.cache') continue;
      const full = join(abs, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) index[relative(dir, full).split(sep).join('/')] = lstatSync(full).size;
      // npm does not create symlinks without workspaces; others are skipped
    }
  }
  walk(join(dir, 'node_modules'));
  return index;
}

function runNpm(args: string[], cwd: string, log: (line: string) => void): Promise<void> {
  const offline = installsOffline();
  if (offline) args = [...args, '--offline'];
  return new Promise((resolve, reject) => {
    const child = spawn(...npmCommand(args), { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, npm_config_update_notifier: 'false' } });
    let out = '';
    const onData = (b: Buffer) => {
      out += b.toString();
      for (const line of b.toString().split('\n')) if (line.trim()) log(line);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    // "offline mode:" is how a run says its cache lacked something (run-state.ts): not the app's failure.
    // Only for a cache miss: another failure offline (a conflict, ERESOLVE) is the install's.
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${offline && out.includes('ENOTCACHED') ? "offline mode: npm's cache does not have every package of this install. " : ''}npm ${args[0]} failed (exit ${code}): ${out.trim().split('\n').slice(-10).join('\n')}`))));
  });
}

/**
 * An install's own overrides: the project's, without those that pin a pnpm-lock.yaml's or yarn.lock's
 * versions (`sandburgPins`, local-packages.ts), or null for none. An install with pins can still
 * start from a closest install's lockfile (one with pins never lends one, recordLends): npm applies
 * its overrides to the tree it is lent.
 */
export function ownOverrides(m: { overrides?: unknown; sandburgPins?: unknown }): Record<string, unknown> | null {
  if (!m.overrides || typeof m.overrides !== 'object') return null;
  const pinned = new Set(Array.isArray(m.sandburgPins) ? m.sandburgPins : []);
  const own = Object.fromEntries(Object.entries(m.overrides as Record<string, unknown>).filter(([name]) => !pinned.has(name)));
  return Object.keys(own).length ? own : null;
}

/**
 * Whether two installs' specs of a dependency are the same for starting one from the other's
 * lockfile: equal, or one a version (pinned from a pnpm-lock.yaml or yarn.lock) that the other's
 * range accepts. npm then moves what differs to this install's specs.
 */
export function sameSpec(theirs: string | undefined, ours: string | undefined): boolean {
  if (theirs === undefined || ours === undefined) return false;
  if (theirs === ours) return true;
  try {
    return (!!semver.valid(ours) && semver.satisfies(ours, theirs)) || (!!semver.valid(theirs) && semver.satisfies(theirs, ours));
  } catch {
    return false;
  }
}
