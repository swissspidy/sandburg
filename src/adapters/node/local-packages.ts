/**
 * Local packages (ADR 0064): a monorepo's workspaces (npm's and yarn's `workspaces`,
 * pnpm-workspace.yaml) and `file:`, `link:` and `workspace:` dependencies on directories inside the
 * project. npm never sees them: the host installs registry packages only, because npm prepares a
 * directory or git dependency on the host whatever `--ignore-scripts` says (spec-guard.ts, ADR 0054).
 *
 * So the plan takes them out of what npm installs. Their registry dependencies are installed at
 * the project's root with the root's own, as npm hoists a workspace's (one a local package needs in
 * another version than the root goes into that package's own node_modules), and each local package
 * is linked where npm would link it, `node_modules/<name>`: the runtime puts the package's files
 * there and resolves them to the package's own directory, as Node resolves a symlink (worker.ts,
 * links.ts). Anything that points outside the project is refused, as unsupported, before anything
 * is installed.
 *
 * A git dependency is a local package too, once the host has fetched its files (git-packages.ts,
 * ADR 0073) into `.sandburg/git/` and mapped its spec there (`.sandburg/git.json`): linked, its
 * registry dependencies installed with the root's. Until then the plan lists it in `git`.
 *
 * Pure (no Node.js imports): the host's install and the page's use the same plan.
 */
import semver from 'semver';
import { isPackageName, parseRegistrySpec, unsupportedDependency } from './spec-guard.ts';
import { extraGitHosts, looksLikeGit, parseGitSpec } from './git-spec.ts';
import { lockPins } from './lockfile-pins.ts';
import { workspaceDirs } from '../../workspaces.ts';
import { parsePackageJson } from '../../framework.ts';
import type { FileTree, PackageJson } from '../../types.ts';

/** What npm installs in one place. */
interface InstallManifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  overrides?: unknown;
}

export interface InstallPlan {
  /** What npm installs at the project's root: its registry dependencies, and those of every local package. */
  root: InstallManifest & { /** The overrides that pin a lockfile's versions (not the project's own): see ownOverrides, install.ts. */ sandburgPins?: string[] };
  /** The root's package-lock.json, without the entries of its local packages (their links and directories), or null. */
  lockfile: string | null;
  /** Registry dependencies a local package needs in another version than the root's: installed into its own node_modules. */
  nested: { dir: string; dependencies: Record<string, string>; lockfile: string | null }[];
  /** Where each local package appears (a project-relative node_modules path) → its directory. */
  links: Record<string, string>;
  /** Workspace packages by name → directory (for `npm -w <name>`, `pnpm --filter <name>`, `yarn workspace <name>`). */
  workspaces: Record<string, string>;
  /** The lockfile other than package-lock.json whose versions the plan pins (lockfile-pins.ts), or null. */
  pinned: 'pnpm-lock.yaml' | 'yarn.lock' | 'bun.lock' | null;
  /** The directories of local packages: their dependencies are installed here, not as projects of their own. */
  local: string[];
  /** Git dependencies whose files the host has not fetched (withGitPackages): left out of everything above. */
  git: { dir: string; name: string; spec: string }[];
}

/** Where the host puts git dependencies' files (git-packages.ts, git-tree.ts): `.sandburg/git/<repository>-<commit>/`. */
export const GIT_DIR = '.sandburg/git';
/** The map of git dependency specs, as package.json names them, to their directories in GIT_DIR (JSON). */
export const GIT_FILE = '.sandburg/git.json';

/** The host's map of git specs to the directories it fetched them into (GIT_FILE), each inside GIT_DIR. */
export function gitDirs(files: FileTree): Record<string, string> {
  const text = files[GIT_FILE];
  if (typeof text !== 'string') return {};
  try {
    const map = JSON.parse(text) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [spec, dir] of Object.entries(map)) if (typeof dir === 'string' && dir.startsWith(`${GIT_DIR}/`) && inside('', dir) === dir) out[spec] = dir;
    return out;
  } catch {
    return {};
  }
}

/** Returned by target() for a git dependency not fetched yet: neither installed nor linked. */
const PENDING = Symbol('git dependency not fetched');

/** A local package the project names but that is not there: the app's mistake, as npm would report it. */
class LocalPackageError extends Error {
  readonly code = 'APP';
  constructor(message: string) {
    super(message);
    this.name = 'LocalPackageError';
  }
}

/** A path inside the project, from `dir` (project-relative) and a relative path; null if it leaves the project. */
function inside(dir: string, path: string): string | null {
  // A Windows path (`file:..\lib`) is written with backslashes: the same path. A drive (`C:\x`,
  // `C:x`, or one further in, `./C:/x`), an absolute or UNC path, or one from home is outside the
  // project: no segment of a path inside it has a `:`.
  const rel = path.replace(/\\/g, '/');
  if (rel.startsWith('/') || rel.startsWith('~')) return null;
  const parts = dir ? dir.split('/') : [];
  for (const p of rel.split('/')) {
    if (p.includes(':')) return null;
    if (!p || p === '.') continue;
    if (p === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(p);
  }
  return parts.join('/');
}

/** Directory `to` from directory `from` (both from the project's root; `to` may lead with `..`, as a lockfile's paths do): `../shared` from `server`. */
function relative(from: string, to: string): string {
  const a = from ? from.split('/') : [];
  const b: string[] = [];
  for (const p of to.replace(/\\/g, '/').split('/')) {
    if (!p || p === '.') continue;
    if (p === '..' && b.length && b[b.length - 1] !== '..') b.pop();
    else b.push(p);
  }
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/');
}

const LOCAL_TARBALL = /\.(tgz|tar|tar\.gz)$/i;

/**
 * The install plan of a project (its files and root package.json); with `at`, of the package in that
 * directory (client/, server/: installed on its own, as npm installs it there), whose `file:` and
 * `link:` dependencies resolve from it and may reach any directory of the project (`file:../shared`).
 * Every directory in the plan is the project's (links, local, nested); its lockfile is the package's.
 * Such a package's workspaces and pnpm-lock.yaml or yarn.lock are not read, and its git dependencies
 * are left in `git` (not fetched).
 */
export function installPlan(files: FileTree, pkg: PackageJson | null, extraHosts: readonly string[] = [], at = ''): InstallPlan {
  const read = (dir: string): PackageJson | null => {
    const text = files[dir ? `${dir}/package.json` : 'package.json'];
    if (typeof text !== 'string') return null;
    try {
      const parsed = parsePackageJson<unknown>(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as PackageJson) : null;
    } catch {
      return null;
    }
  };
  const root = pkg ?? {};
  const members = at ? [] : workspaceDirs(files, pkg);
  const workspaces: Record<string, string> = {};
  const manifests = new Map<string, PackageJson>();
  for (const dir of members) {
    const manifest = read(dir);
    if (!manifest) throw new LocalPackageError(`npm error code EJSONPARSE: ${dir}/package.json is not a valid package.json`);
    manifests.set(dir, manifest);
    if (typeof manifest.name !== 'string') continue;
    // A workspace's name is where it is linked (node_modules/<name>): a package name, nothing else.
    if (!isPackageName(manifest.name)) throw new LocalPackageError(`npm error code EINVALIDPACKAGENAME: ${dir}/package.json: "${manifest.name}" is not a valid package name`);
    const other = own(workspaces, manifest.name);
    if (other !== undefined) throw new LocalPackageError(`npm error must not have multiple workspaces with the same name: package '${manifest.name}' in ${other} and ${dir}`);
    workspaces[manifest.name] = dir;
  }
  const pins = at ? null : lockPins(files);
  const fetched = at ? {} : gitDirs(files);
  // Where npm installs the root package's dependencies; and a lockfile's locations, from there.
  const top = at ? `${at}/node_modules/` : 'node_modules/';
  const fromAt = (dir: string) => relative(at, dir);
  const git: InstallPlan['git'] = [];
  let pinnedAny = false;
  // Whether every registry dependency the packages declare is at its locked version: the lockfile
  // is as new as the package.json files, and what it resolved below them still holds.
  let pinnedAll = true;
  const pin = (dir: string, name: string, spec: string): string => {
    const version = pins?.direct(dir, name, spec);
    if (!version) {
      pinnedAll = false;
      return spec;
    }
    pinnedAny = true;
    return version;
  };

  /** The directory a dependency of the package at `dir` links to, or null for a registry dependency. */
  const target = (dir: string, name: string, spec: string): string | null | typeof PENDING => {
    const s = spec.trim();
    const at = dir || '.';
    // A git dependency: the directory the host fetched it into, or pending until it has (what it
    // cannot fetch is refused here, for the probe to say).
    const gitSpec = parseGitSpec(s, extraHosts);
    if (gitSpec && 'unsupported' in gitSpec) throw unsupportedDependency(name, spec, `${gitSpec.unsupported}; only public repositories on GitHub, GitLab and Bitbucket (and hosts in SANDBURG_GIT_HOSTS) are fetched`);
    if (gitSpec) {
      const found = own(fetched, s);
      if (found !== undefined) {
        if (!read(found)) throw new LocalPackageError(`npm error code EJSONPARSE: ${name}@${spec}: its package.json is not a valid package.json`);
        return found;
      }
      git.push({ dir, name, spec: s });
      return PENDING;
    }
    if (s.startsWith('workspace:')) {
      const rest = s.slice('workspace:'.length);
      // `workspace:*`, `workspace:^1.0.0`, `workspace:other@*` (an alias), `workspace:packages/x` (yarn: a path).
      const alias = /^((?:@[^/@]+\/)?[^/@]+)@(.*)$/.exec(rest);
      const wanted = alias ? alias[1] : name;
      if (!alias && (rest.startsWith('.') || rest.includes('/'))) {
        const path = inside(dir, rest);
        if (path === null) throw unsupportedDependency(name, spec, 'it points outside the project; only packages inside the project are linked');
        if (!members.includes(path)) throw new LocalPackageError(`${at}: ${name}@${spec}: ${path} is not one of the project's workspaces`);
        return path;
      }
      const found = own(workspaces, wanted);
      if (found === undefined) throw new LocalPackageError(`${at}: ${name}@${spec}: no workspace package is named "${wanted}" (ERR_PNPM_WORKSPACE_PKG_NOT_FOUND)`);
      return found;
    }
    const path = /^(file|link):/.test(s) ? s.slice(s.indexOf(':') + 1) : /^(\.{1,2}([\\/]|$)|[\\/]|~[\\/])/.test(s) ? s : null;
    if (path !== null) {
      if (LOCAL_TARBALL.test(path)) throw unsupportedDependency(name, spec, 'local tarballs are not installed; only npm registry versions and package directories inside the project are');
      const local = inside(dir, path);
      if (local === null) throw unsupportedDependency(name, spec, 'it points outside the project; only packages inside the project are linked');
      if (local === dir) throw unsupportedDependency(name, spec, 'a package cannot depend on its own directory');
      // The root is the project, installed and served at '': not a package another one links.
      if (local === '') throw unsupportedDependency(name, spec, "it points to the project's root; only packages in the project's directories are linked");
      if (!read(local)) throw new LocalPackageError(`${at}: ${name}@${spec}: no package.json at ${local || '.'}`);
      return local;
    }
    // npm links a workspace for a plain range its version satisfies.
    const ws = own(workspaces, name);
    const version = ws !== undefined ? manifests.get(ws)?.version : undefined;
    if (ws !== undefined && (s === '*' || s === '' || (typeof version === 'string' && semver.validRange(s) && semver.satisfies(version, s, { includePrerelease: true })))) return ws;
    if (parseRegistrySpec(name, s)) return null;
    throw unsupportedDependency(name, spec);
  };

  // The root, every workspace, and each package a file:/link: dependency reaches: their dependencies
  // in that order (a workspace's and the root's devDependencies too, as npm installs them), and a
  // local package's peer dependencies (npm 7 and later install them). Optional dependencies are left
  // out, for every package, as the install leaves them out (--omit=optional; WebAssembly builds
  // replace native ones, install-rules.ts).
  const wants: { dir: string; name: string; spec: string; field: 'dependencies' | 'devDependencies' }[] = [];
  const peers: { dir: string; name: string; spec: string }[] = [];
  const declared: { dir: string; name: string; to: string }[] = [];
  const queue: { dir: string; manifest: PackageJson; dev: boolean }[] = [{ dir: at, manifest: root, dev: true }, ...members.map((dir) => ({ dir, manifest: manifests.get(dir)!, dev: true }))];
  const seen = new Set(queue.map((q) => q.dir));
  for (let i = 0; i < queue.length; i++) {
    const { dir, manifest, dev } = queue[i];
    for (const field of dev ? (['dependencies', 'devDependencies'] as const) : (['dependencies'] as const)) {
      const deps = manifest[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const [name, raw] of Object.entries(deps)) {
        // A dependency's name is where it is installed or linked: a package name, nothing else.
        if (!isPackageName(name)) throw new LocalPackageError(`npm error code EINVALIDPACKAGENAME: ${dir || '.'}: dependency "${name}" is not a valid package name`);
        const spec = String(raw);
        const to = target(dir, name, spec);
        if (to === PENDING) continue;
        if (to === null) {
          wants.push({ dir, name, spec: pin(dir, name, spec), field });
          continue;
        }
        declared.push({ dir, name, to });
        if (!seen.has(to)) {
          seen.add(to);
          queue.push({ dir: to, manifest: read(to)!, dev: false });
        }
      }
    }
    if (dir !== at && manifest.peerDependencies && typeof manifest.peerDependencies === 'object') {
      const meta = (manifest.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean } | undefined>;
      for (const [name, raw] of Object.entries(manifest.peerDependencies as Record<string, unknown>)) {
        if (meta[name]?.optional || !isPackageName(name) || !parseRegistrySpec(name, String(raw))) continue;
        peers.push({ dir, name, spec: String(raw) });
      }
    }
  }
  const local = [...seen].filter((d) => d !== at).sort();

  // Without local packages or pins, what npm installs is the project's own package.json (and the
  // install's key, a digest of it, is the one it was).
  const lockText = files[at ? `${at}/package-lock.json` : 'package-lock.json'];
  const lock = typeof lockText === 'string' ? lockText : null;
  if (!local.length && !pins && !git.length) {
    return { root: { dependencies: root.dependencies, devDependencies: root.devDependencies, overrides: root.overrides }, lockfile: lock, nested: [], links: {}, workspaces, pinned: null, local, git };
  }
  const tree = lock !== null && local.length ? lockTree(lock) : null;

  const dependencies: Record<string, string> = {};
  const devDependencies: Record<string, string> = {};
  const nested = new Map<string, Record<string, string>>();
  const hoisted = (name: string) => own(dependencies, name) ?? own(devDependencies, name);
  // A local package outside the package installed (a client/ package's file:../shared) has its
  // dependencies installed in its own node_modules, as npm installs a linked directory outside its root.
  const outside = (dir: string) => !!at && dir !== at && !dir.startsWith(`${at}/`);
  for (const w of wants) {
    if (w.dir === at) (w.field === 'dependencies' ? dependencies : devDependencies)[w.name] = w.spec;
  }
  // A name the root links to a local package of its own keeps the top: a local package's registry
  // range of it goes into that package's node_modules.
  const rootLinked = new Set(declared.filter((d) => d.dir === at).map((d) => d.name));
  for (const w of wants) {
    if (w.dir === at) continue;
    if (rootLinked.has(w.name) || outside(w.dir)) {
      nested.set(w.dir, { ...nested.get(w.dir), [w.name]: w.spec });
      continue;
    }
    const there = hoisted(w.name);
    // A local package's dependencies are installed with the root's: one copy, which every package
    // finds (two copies of React in one app do not work). Only a range that copy cannot serve (the
    // locked version, or any version in both ranges) goes into the package's own node_modules.
    if (there === undefined) dependencies[w.name] = w.spec;
    else if (there === w.spec) continue;
    else {
      const locked = tree ? own(tree.packages, `node_modules/${w.name}`)?.version : undefined;
      if (typeof locked === 'string' ? semver.satisfies(locked, w.spec, { loose: true }) : compatible(there, w.spec)) {
        // Without a lockfile, npm picks one version in both ranges.
        if (typeof locked !== 'string') (Object.hasOwn(dependencies, w.name) ? dependencies : devDependencies)[w.name] = bothRanges(there, w.spec);
      } else nested.set(w.dir, { ...nested.get(w.dir), [w.name]: w.spec });
    }
  }
  // A local package's peers come from the top, as npm installs them; one the packages already
  // install is that one.
  for (const { dir, name, spec } of peers) if (outside(dir)) nested.set(dir, { [name]: spec, ...nested.get(dir) });
  else if (hoisted(name) === undefined && own(workspaces, name) === undefined && !declared.some((d) => d.name === name)) dependencies[name] = spec;

  // npm links every workspace at the top of node_modules, and a file:/link: dependency there unless
  // that place is taken (then into its dependent's node_modules). A registry package of the same
  // name keeps the top.
  const links: Record<string, string> = {};
  for (const [name, dir] of Object.entries(workspaces)) if (hoisted(name) === undefined) links[`node_modules/${name}`] = dir;
  for (const { dir, name, to } of declared) {
    const atTop = `${top}${name}`;
    // A package outside the one installed resolves from its own directory up, never from that one's
    // node_modules: its file:/link: packages go into its own.
    if (!outside(dir) && own(links, atTop) === to) continue;
    const link = !outside(dir) && own(links, atTop) === undefined && hoisted(name) === undefined ? atTop : dir ? `${dir}/node_modules/${name}` : atTop;
    // Not a package inside itself (client/ → server/ → client/: client/node_modules/c), its own
    // descendant: it is there as it is.
    if (!link.startsWith(`${to}/`)) links[link] = to;
  }

  // The lockfile's single-version packages, pinned with overrides when every dependency the packages
  // declare is at its locked version (with one that is not, the lockfile's tree below it no longer
  // holds); never one the project names itself (npm refuses an override that differs from a direct
  // dependency's spec), nor one it overrides.
  const named = new Set([...wants.map((w) => w.name), ...peers.map((p) => p.name), ...declared.map((d) => d.name), ...Object.keys(workspaces)]);
  const mine = root.overrides && typeof root.overrides === 'object' ? (root.overrides as Record<string, unknown>) : null;
  let overrides: unknown = root.overrides;
  let sandburgPins: string[] | undefined;
  if (pins && pinnedAll) {
    const singles = Object.entries(pins.single).filter(([name]) => !named.has(name) && !(mine && Object.hasOwn(mine, name)) && isPackageName(name));
    if (singles.length) {
      overrides = { ...Object.fromEntries(singles), ...mine };
      sandburgPins = singles.map(([name]) => name);
      pinnedAny = true;
    }
  }

  return {
    root: { dependencies, devDependencies, overrides, ...(sandburgPins && { sandburgPins }) },
    lockfile: tree ? withoutLocal(tree, local.map(fromAt), { dependencies, devDependencies }) : lock,
    nested: [...nested].sort(([a], [b]) => a.localeCompare(b)).map(([dir, deps]) => ({ dir, dependencies: deps, lockfile: tree ? nestedLock(tree, fromAt(dir), deps, local.map(fromAt)) : null })),
    links,
    workspaces,
    pinned: pinnedAny ? pins!.source : null,
    local,
    git,
  };
}

/** `object[key]` when the object has it itself (a name such as `constructor` is not its prototype's). */
function own<T>(object: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}

/**
 * A range of the versions in both `a` and `b`: each pair of their comparator sets that has a version
 * in common, joined by `||` (`^18.2.0` and `^18.0.0 || ^19.0.0` is `>=18.2.0 <19.0.0-0 >=18.0.0
 * <19.0.0-0`). Writing the two ranges side by side would not do: in a range, `||` binds less tightly
 * than a space.
 */
function bothRanges(a: string, b: string): string {
  const sets = (range: string) => new semver.Range(range, { loose: true }).set;
  const text = (set: readonly semver.Comparator[]) => set.map((c) => c.value).filter(Boolean).join(' ');
  const out = new Set<string>();
  for (const x of sets(a)) {
    for (const y of sets(b)) {
      if (prereleasesAgree(x, y) && semver.intersects(text(x) || '*', text(y) || '*', { loose: true })) out.add([text(x), text(y)].filter(Boolean).join(' ') || '*');
    }
  }
  return [...out].join(' || ');
}

/**
 * Whether two comparator sets admit the same prereleases. A set admits a prerelease only of a
 * version one of its comparators names with a prerelease (`>=19.0.0-rc.0` admits 19.0.0-rc.1;
 * `<19.0.0` admits no 19.0.0-rc), so a pair whose comparator admits prereleases of a version the
 * other set names with none would let npm pick a prerelease that set rejects. The upper bound
 * `<x.y.z-0` that `^` and `~` ranges have admits none.
 */
function prereleasesAgree(x: readonly semver.Comparator[], y: readonly semver.Comparator[]): boolean {
  const named = (c: semver.Comparator) => (c.semver.prerelease?.length ? `${c.semver.major}.${c.semver.minor}.${c.semver.patch}` : null);
  const admits = (c: semver.Comparator) => named(c) !== null && !(c.operator === '<' && c.semver.prerelease.join('.') === '0');
  const covered = (from: readonly semver.Comparator[], other: readonly semver.Comparator[]) => from.filter(admits).every((c) => other.some((d) => named(d) === named(c)));
  return covered(x, y) && covered(y, x);
}

/** Whether one version can be in both ranges (two ranges, not dist-tags or aliases), as npm picks one. */
function compatible(a: string, b: string): boolean {
  try {
    return !!semver.validRange(a, { loose: true }) && !!semver.validRange(b, { loose: true }) && bothRanges(a, b) !== '';
  } catch {
    return false;
  }
}

interface LockTree {
  lockfileVersion?: number;
  packages: Record<string, { version?: unknown; link?: unknown; resolved?: unknown } | null>;
  dependencies?: Record<string, { version?: unknown } | null>;
  [k: string]: unknown;
}

/** A package-lock.json as parsed, or null when it is not one (npm reports that). A v1 lockfile has no `packages`. */
function lockTree(text: string): LockTree | null {
  try {
    const lock = JSON.parse(text) as LockTree;
    if (!lock || typeof lock !== 'object') return null;
    if (!lock.packages || typeof lock.packages !== 'object') lock.packages = {};
    return lock;
  } catch {
    return null;
  }
}

/**
 * A package-lock.json without its local packages: their link entries (`node_modules/web` →
 * `apps/web`), their directories' entries (`apps/web`, `apps/web/node_modules/…`) and the back-compat
 * tree of a v1 or v2 lockfile, whose entries for them are `file:` versions (a v1 lockfile keeps the
 * rest of its tree). The root's entry is the plan's. What is left are registry packages, checked
 * as any lockfile is (assertRegistryLockfile); npm reconciles the tree with the plan's package.json.
 */
function withoutLocal(lock: LockTree, local: string[], root: InstallManifest): string {
  const dirs = new Set(local);
  const isLocal = (loc: string) => local.some((d) => loc === d || loc.startsWith(`${d}/`));
  const localEntry = (version: unknown) => typeof version === 'string' && /^(file|link):/.test(version) && dirs.has(relative('', version.slice(version.indexOf(':') + 1)));
  // A git dependency's entry (npm's clone of it), and what is nested in it: the host fetched it
  // itself (git-packages.ts) and links it; the tree npm resolves is checked again for any other.
  const gitEntry = (entry: { version?: unknown; resolved?: unknown } | null) => !!entry && [entry.version, entry.resolved].some((v) => typeof v === 'string' && looksLikeGit(v));
  if (!Object.keys(lock.packages).length) {
    // v1: the tree by name; a local package's entry (and what is nested in it) goes.
    const dependencies = Object.fromEntries(Object.entries(lock.dependencies ?? {}).filter(([, e]) => !localEntry(e?.version) && !gitEntry(e)));
    const v1: Record<string, unknown> = { ...lock, dependencies };
    delete v1.packages;
    return JSON.stringify(v1, null, 2);
  }
  const packages: Record<string, unknown> = {};
  const gitLocs = Object.entries(lock.packages).filter(([loc, e]) => loc !== '' && gitEntry(e)).map(([loc]) => loc);
  for (const [loc, entry] of Object.entries(lock.packages)) {
    if (loc === '') continue;
    if (isLocal(loc)) continue;
    if (gitLocs.some((g) => loc === g || loc.startsWith(`${g}/`))) continue;
    if (entry && entry.link === true && typeof entry.resolved === 'string' && dirs.has(relative('', entry.resolved))) continue;
    packages[loc] = entry;
  }
  const rest: Record<string, unknown> = { ...lock };
  delete rest.dependencies;
  return JSON.stringify({ ...rest, lockfileVersion: Math.max(3, lock.lockfileVersion ?? 3), packages: { '': { dependencies: root.dependencies, devDependencies: root.devDependencies }, ...packages } }, null, 2);
}

/**
 * The lockfile of a local package's own install (its dependencies in versions the root's cannot
 * serve): the package-lock's entries under its node_modules, where npm put them, or null if it has
 * none (they resolve from their ranges). Its links to local packages go, as withoutLocal drops the root's.
 */
function nestedLock(lock: LockTree, dir: string, dependencies: Record<string, string>, local: string[]): string | null {
  const prefix = `${dir}/node_modules/`;
  const dirs = new Set(local);
  const packages: Record<string, unknown> = {};
  for (const [loc, entry] of Object.entries(lock.packages)) {
    if (!loc.startsWith(prefix)) continue;
    if (entry && entry.link === true && typeof entry.resolved === 'string' && dirs.has(relative('', entry.resolved))) continue;
    packages[`node_modules/${loc.slice(prefix.length)}`] = entry;
  }
  if (!Object.keys(packages).length) return null;
  return JSON.stringify({ name: 'sandburg-nested', lockfileVersion: 3, requires: true, packages: { '': { dependencies }, ...packages } }, null, 2);
}

/** Plans by project files, and by the package's directory (a run's probe, install and warm check ask for the same project's). */
const plans = new WeakMap<FileTree, Map<string, { pkg: PackageJson | null; plan: InstallPlan }>>();

/** The install plan of a project, or (`at`) of its package in that directory (installPlan), worked out once for its files. */
export function planOf(project: { files: FileTree; packageJson: PackageJson | null }, at = '', pkg: PackageJson | null = project.packageJson): InstallPlan {
  let byDir = plans.get(project.files);
  if (!byDir) plans.set(project.files, (byDir = new Map()));
  const known = byDir.get(at);
  if (known && known.pkg === pkg) return known.plan;
  const plan = installPlan(project.files, pkg, extraGitHosts(globalThis.process?.env?.SANDBURG_GIT_HOSTS), at);
  byDir.set(at, { pkg, plan });
  return plan;
}
