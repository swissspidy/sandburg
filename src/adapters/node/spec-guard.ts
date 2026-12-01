/**
 * The host installs an untrusted project's dependencies with npm. npm (through pacote) runs a
 * dependency's `prepare` script when it fetches it from a git remote or a local directory, even under
 * `--ignore-scripts`: that flag only governs the *project's* lifecycle scripts, not the preparation of
 * git and directory dependencies. A registry version never runs anything on the host. So the host
 * installs registry dependencies only: a plain semver range, version or dist-tag, or an `npm:` alias
 * to one. Anything that names a protocol (`git+ssh:`, `file:`, `https:`, `link:`, `workspace:`) or a
 * path (`../x`, a `user/repo` shorthand) is refused before npm runs.
 *
 * This is an allowlist of shapes, not a denylist of prefixes: a range contains only semver's own
 * characters, so a spec with a `:` or a `/` outside an alias name, or a bare `.`/`..`, is not a
 * registry spec whatever its prefix. The browser installer applies this rule too
 * (browser-npm/resolve.ts); on the host it also covers the lockfile a project may carry.
 */

/** Semver ranges, versions and dist-tags: npm's own range characters, letters and digits. No path or protocol. */
const RANGE = /^[\w.\-+~^><=*|\sxX]*$/;
/** A package name, optionally scoped (npm's rules, loosely): no leading dot, no path or protocol characters. */
const NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

/** Whether `name` is a package name (no path, protocol or other character npm refuses in one). */
export function isPackageName(name: string): boolean {
  return NAME.test(name);
}
/** A local-tarball extension: npm treats a spec ending in one as a file, whatever else it looks like. */
const TARBALL = /\.(tgz|tar|tar\.gz)$/i;
/** An `npm:` alias to a registry package: `npm:name` or `npm:@scope/name@range`. */
const ALIAS = /^npm:((?:@[^/@\s]+\/)?[^@/\s:]+)(?:@(.*))?$/s;

/**
 * A semver range, version or dist-tag, and nothing npm would treat as a path or a local tarball: a
 * leading "." (`.`, `..`, `./x`) is a directory, and a `.tgz`/`.tar`/`.tar.gz` suffix is a file, even
 * without a slash or a protocol.
 */
function isRegistryRange(range: string): boolean {
  if (range.startsWith('.') || TARBALL.test(range)) return false;
  return RANGE.test(range);
}

/**
 * The package and range a registry spec names (`name` is the dependency's own, unless an `npm:`
 * alias names another; an empty range is `latest`), or null for anything else: the one parse of a
 * spec, for the host's check and the browser installer's resolution alike.
 */
export function parseRegistrySpec(name: string, spec: string): { name: string; range: string } | null {
  const s = spec.trim();
  const alias = ALIAS.exec(s);
  if (alias) {
    const [, aliased, range] = alias;
    // The aliased package must be a name, not a path or a local tarball (npm reparses it: `npm:.tgz` is a file).
    if (!NAME.test(aliased) || TARBALL.test(aliased)) return null;
    if (range !== undefined && !isRegistryRange(range)) return null;
    return { name: aliased, range: range?.trim() || 'latest' };
  }
  return isRegistryRange(s) ? { name, range: s || 'latest' } : null;
}

/** Whether `spec` (a dependency value) resolves to a registry package, and nothing a fetcher would prepare. */
export function isRegistrySpec(spec: string): boolean {
  return parseRegistrySpec('', spec) !== null;
}

/** Thrown when a project asks for a dependency the host does not install (not a registry version). */
export class UnsupportedDependencyError extends Error {
  readonly code = 'UNSUPPORTED';
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedDependencyError';
  }
}

/**
 * What a spec that is not a registry version names, for the error that refuses it: `name@spec: a git
 * repository dependency` reads better than a list of everything that is not supported.
 */
function specKind(spec: string): string {
  const s = spec.trim();
  if (s.startsWith('workspace:')) return 'a workspace: dependency';
  if (/^(git\+|git:)/.test(s) || /^(github|gitlab|bitbucket|gist):/.test(s) || /\.git(#.*)?$/.test(s) || /^[\w.-]+@[\w.-]+:/.test(s)) return 'a git repository dependency';
  if (/^https?:/.test(s)) return 'a URL dependency';
  if (TARBALL.test(s)) return 'a local tarball dependency';
  if (/^(file|link):/.test(s) || /^(\.{1,2}|~)?[\\/]/.test(s) || s === '.' || s === '..') return 'a local directory dependency';
  if (/^[\w.-]+\/[\w.-]+(#.*)?$/.test(s)) return 'a GitHub repository (user/repo) dependency';
  return 'not a registry version';
}

/** The refusal of `name@spec`, worded for what it names. */
export function unsupportedDependency(name: string, spec: string, why = 'only npm registry versions and packages inside the project can be installed'): UnsupportedDependencyError {
  return new UnsupportedDependencyError(`${name}@${spec}: ${specKind(spec)}; ${why}`);
}

function reject(name: string, spec: string): never {
  throw unsupportedDependency(name, spec, 'only registry versions can be installed (not files, links, git or URLs)');
}

/** Validates each string leaf of an `overrides` tree (values are specs, except a nested object of more overrides). */
function checkOverrides(overrides: unknown, where: string): void {
  if (!overrides || typeof overrides !== 'object') return;
  for (const [key, value] of Object.entries(overrides as Record<string, unknown>)) {
    if (typeof value === 'string') {
      // An override value may be a bare version with a leading "$" (reuse the root's) — that is a range.
      if (value.startsWith('$')) continue;
      if (!isRegistrySpec(value)) reject(`${where}.${key}`, value);
    } else checkOverrides(value, `${where}.${key}`);
  }
}

/** Refuses a manifest whose dependencies, devDependencies or overrides name anything but registry versions. */
export function assertRegistryManifest(manifest: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; overrides?: unknown }): void {
  for (const field of ['dependencies', 'devDependencies'] as const) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (typeof spec !== 'string' || !isRegistrySpec(spec)) reject(name, String(spec));
    }
  }
  checkOverrides(manifest.overrides, 'overrides');
}

/**
 * The origins a package may be fetched from: the public registry, the one in the environment
 * (npm_config_registry) and `configured`, the registries of npm's own configuration (the host passes
 * package-store.ts' npmConfig: a mirror or a scope's registry in the user's .npmrc). A lockfile's
 * `resolved` tarball URLs point at the registry that produced them; anything else is another host
 * the install would reach. Each is its base URL without a trailing slash (a mirror's may have a
 * path), from which a package's tarball URL is told (canonicalTarballs).
 */
export function registryOrigins(configured: string[] = []): Set<string> {
  const out = new Set<string>(['https://registry.npmjs.org']);
  for (const reg of [process.env.npm_config_registry, ...configured]) {
    if (!reg) continue;
    const url = URL.parse(reg);
    // Not a URL: the others stand.
    if (url) out.add(`${url.origin}${url.pathname}`.replace(/\/+$/, ''));
  }
  return out;
}

/** A `version`/`from` string that names a non-registry source (a protocol or a path): git, file, link, a URL. */
function nonRegistryVersion(value: string): boolean {
  // A v1 lockfile (and v2's back-compat tree) records an alias's version as `npm:name@version`.
  if (value.startsWith('npm:')) return !isRegistrySpec(value);
  return /:\/\/|^(git\+|git:|file:|link:|workspace:|github:|gitlab:|bitbucket:|gist:|https?:)/.test(value) || value.startsWith('/') || /^\.\.?[/\\]/.test(value);
}

/** A `resolved` string that points anywhere but an allowed registry origin (another host, or a non-URL such as git+…/file:). */
function resolvedOffRegistry(value: string, registries: Set<string>): boolean {
  const url = URL.parse(value);
  return !url || ![...registries].some((reg) => URL.parse(reg)?.origin === url.origin);
}

/**
 * The tarball URLs the allowed registries give `name@version` (`<registry>/@scope/pkg/-/pkg-1.0.0.tgz`),
 * as npm writes them in `resolved`. A lockfile could name any tarball on the registry for any entry,
 * and integrity only says the tarball is the one named: `node_modules/ms` resolved to is-number's
 * tarball (with its integrity) would install is-number as ms. So a registry `resolved` must be the
 * tarball of the package at that location.
 */
function canonicalTarballs(name: string, version: string, registries: Set<string>): string[] {
  const base = name.slice(name.lastIndexOf('/') + 1);
  return [...registries].map((reg) => `${reg}/${name}/-/${base}-${version}.tgz`);
}

/** Whether `resolved` is one of `expected`, read as URLs (an explicit default port or a host's case aside), with no query or fragment. */
function isTarball(resolved: string, expected: string[]): boolean {
  const url = URL.parse(resolved);
  if (!url || url.search || url.hash) return false;
  return expected.some((e) => URL.parse(e)?.href === url.href);
}

/** A semver version (what a registry tarball is named by): no path characters, so no `..` either. */
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** Refuses entry `at`'s registry `resolved` unless it is the tarball of `name@version`. */
function checkTarball(at: string, resolved: string, name: string | null, version: unknown, registries: Set<string>): void {
  if (name === null || !isPackageName(name)) throw new UnsupportedDependencyError(`${at}: the lockfile resolves it to ${resolved}, but names no package for it, so the tarball cannot be checked`);
  if (typeof version !== 'string' || !VERSION.test(version)) throw new UnsupportedDependencyError(`${at}: the lockfile resolves ${name} to ${resolved}, but gives no version for it (${JSON.stringify(version ?? null)}), so the tarball cannot be checked`);
  const expected = canonicalTarballs(name, version, registries);
  if (!isTarball(resolved, expected)) {
    const others = expected.length > 1 ? ', or the same path on another allowed registry' : '';
    throw new UnsupportedDependencyError(`${at}: the lockfile resolves ${name}@${version} to ${resolved}, which is not that package's tarball (expected ${expected[0]}${others})`);
  }
}

/** The package at a `packages` location (`node_modules/a/node_modules/@s/b` → `@s/b`), or null for one outside node_modules. */
function nameAt(loc: string): string | null {
  const i = loc.lastIndexOf('node_modules/');
  return i === -1 ? null : loc.slice(i + 'node_modules/'.length);
}

/**
 * Refuses a lockfile that installs anything but registry packages: a `link` entry, a package whose
 * `resolved` is not its own tarball on an allowed registry (canonicalTarballs), or a git/file/path
 * `version` or `from`. npm would clone, fetch or prepare such an entry during the install the store
 * falls back to (and `npm cache add` of an off-registry `resolved` fetches that host). Used for the
 * project's own lockfile and, after resolution, for the tree npm resolved (its transitive dependencies).
 */
export function assertRegistryLockfile(lockText: string, registries: Set<string> = registryOrigins()): void {
  let lock: unknown;
  try {
    lock = JSON.parse(lockText);
  } catch {
    // Not JSON: npm will reject it without fetching anything.
    return;
  }
  if (!lock || typeof lock !== 'object') return;
  const l = lock as { packages?: Record<string, unknown>; dependencies?: Record<string, unknown> };
  // npm lockfile v2/v3: the `packages` map (keyed by location).
  for (const [loc, entry] of Object.entries(l.packages ?? {})) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as { link?: unknown; resolved?: unknown; version?: unknown; name?: unknown } & Record<string, unknown>;
    const at = loc || '<root>';
    if (e.link === true) reject(at, 'link:');
    if (typeof e.resolved === 'string' && e.resolved !== '' && resolvedOffRegistry(e.resolved, registries)) reject(at, e.resolved);
    if (typeof e.version === 'string' && nonRegistryVersion(e.version)) reject(at, e.version);
    // An alias's entry (`node_modules/foo`, an `npm:ms@…` dependency) names its package; any other's is its location's.
    if (typeof e.resolved === 'string' && e.resolved !== '') checkTarball(at, e.resolved, typeof e.name === 'string' ? e.name : nameAt(loc), e.version, registries);
    // The dependency ranges each package declares: a git, directory or URL spec here is a transitive
    // non-registry dependency (npm may leave it as an empty node the full install would then fetch).
    for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      const deps = e[field];
      if (!deps || typeof deps !== 'object') continue;
      for (const [dep, spec] of Object.entries(deps as Record<string, unknown>)) {
        if (typeof spec === 'string' && !isRegistrySpec(spec)) reject(`${at} → ${dep}`, spec);
      }
    }
  }
  // npm lockfile v1 (and the v2 back-compat tree): nested `dependencies`.
  const walk = (deps: Record<string, unknown> | undefined, path: string): void => {
    for (const [name, entry] of Object.entries(deps ?? {})) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as { resolved?: unknown; version?: unknown; from?: unknown; dependencies?: Record<string, unknown> };
      const at = path ? `${path}/${name}` : name;
      if (typeof e.resolved === 'string' && e.resolved !== '' && resolvedOffRegistry(e.resolved, registries)) reject(at, e.resolved);
      for (const value of [e.version, e.from]) {
        if (typeof value === 'string' && value !== '' && nonRegistryVersion(value)) reject(at, value);
      }
      if (typeof e.resolved === 'string' && e.resolved !== '') {
        // An alias's version is the package it names, at its version: `npm:ms@2.1.3`.
        const alias = typeof e.version === 'string' ? /^npm:((?:@[^/@]+\/)?[^@/]+)@(.+)$/.exec(e.version) : null;
        checkTarball(at, e.resolved, alias ? alias[1] : name, alias ? alias[2] : e.version, registries);
      }
      walk(e.dependencies, at);
    }
  };
  walk(l.dependencies, '');
}
