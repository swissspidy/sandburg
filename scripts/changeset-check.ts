/**
 * A pull request that changes what a package does adds or edits a changeset in .changeset/ that names
 * that package: sandburg for src/ and bin/, a workspace package (the root package.json's workspaces)
 * for its src/, and either for its package.json's dependencies, exports, bin, engines or files. A
 * change to tests, docs, CI or scripts needs none, and neither does a package.json that changes the
 * package's version: that is the release, which uses the changesets up. CI runs it on pull requests; the label "no
 * changeset" opts a change out (a refactor, or a follow-up to a changeset not yet released). It runs
 * in its own workflow (.github/workflows/changeset.yml), again when that label is added or removed.
 *
 *   node scripts/changeset-check.ts <base-ref>   # e.g. origin/main
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { packages as repoPackages } from './release-plan.ts';

const PACKAGE_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'exports', 'bin', 'engines', 'files'] as const;

type PackageJsonChange = { before: Record<string, unknown>; after: Record<string, unknown> };
type Package = { dir: string; name: string };

/** A changeset file: .changeset/<name>.md, not its README. */
export const isChangeset = (f: string) => /^\.changeset\/(?!README\.md$)[^/]+\.md$/.test(f);

/**
 * The packages a changeset's front matter releases (`"name": minor`), as @changesets/parse reads it
 * (a unit test compares the two): top-level keys only, so a nested entry (metadata such as
 * `_:\n  sandburg: patch`) releases nothing. Not that parser itself: this check runs with no install.
 */
export function changesetPackages(text: string): string[] {
  const front = /^---\r?\n([\s\S]*?)\r?\n?---/.exec(text);
  if (!front) return [];
  return front[1].split(/\r?\n/).flatMap((line) => {
    // Unindented; the type plain or quoted; a YAML comment may follow ("sandburg": "patch" # a fix).
    const m = /^(["']?)([^"'\s#][^"']*?)\1\s*:\s*(["']?)(major|minor|patch|none)\3(?:\s+#.*)?\s*$/.exec(line);
    return m && m[4] !== 'none' ? [m[2]] : [];
  });
}

/** The package a changed file belongs to, if it is one of a package's sources. */
function sourceOf(file: string, packages: Package[]): Package | undefined {
  return packages.find((p) => (p.dir === '.' ? /^(src|bin)\//.test(file) : file.startsWith(`${p.dir}/src/`)));
}

export interface ChangesetCheckInput {
  /** Each changed published package.json, before and after, by path. */
  packageJsons?: Record<string, PackageJsonChange>;
  /** The paths of `changed` the pull request removes: a removed changeset is no release note, a removed source file still changes its package. */
  deleted?: string[];
  /** The text of each changeset the pull request adds or edits, by path. */
  changesets?: Record<string, string>;
  /** The repository's packages (default: sandburg and the workspace packages). */
  packages?: Package[];
}

/**
 * Why `changed` (repo-relative paths: added, modified and deleted) needs a changeset it lacks, or
 * undefined when it needs none or its changesets name every package it changes.
 */
export function missingChangeset(changed: string[], { packageJsons = {}, deleted = [], changesets = {}, packages = repoPackages() }: ChangesetCheckInput = {}): string | undefined {
  const named = new Set(changed.filter((f) => isChangeset(f) && !deleted.includes(f)).flatMap((f) => changesetPackages(changesets[f] ?? '')));
  /** Package name → the files that change it. */
  const changes = new Map<string, string[]>();
  const add = (name: string, what: string) => changes.set(name, [...(changes.get(name) ?? []), what]);
  for (const file of changed) {
    const pkg = sourceOf(file, packages);
    if (pkg) add(pkg.name, file);
  }
  for (const pkg of packages) {
    const path = pkg.dir === '.' ? 'package.json' : `${pkg.dir}/package.json`;
    const change = packageJsons[path];
    if (!changed.includes(path) || !change) continue;
    // A new version is the release itself (Changesets' "Version packages" pull request): it uses up
    // the changesets, and the dependency ranges it moves (updateInternalDependencies) are part of it.
    if (typeof change.before.version === 'string' && change.before.version !== change.after.version) continue;
    const fields = PACKAGE_FIELDS.filter((k) => JSON.stringify(change.before[k]) !== JSON.stringify(change.after[k]));
    if (fields.length) add(pkg.name, `${path}'s ${fields.join(', ')}`);
  }
  const missing = [...changes].filter(([name]) => !named.has(name));
  if (!missing.length) return undefined;
  return missing.map(([name, what]) => `${name} changed (${what.slice(0, 3).join(', ')}${what.length > 3 ? ', …' : ''}) and no changeset names it`).join('; ');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const base = process.argv[2] ?? 'origin/main';
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
  const mergeBase = git('merge-base', base, 'HEAD').trim();
  // --no-renames: a file moved out of src/ is listed as removed from src/, not only at its new path.
  const changed = git('diff', '--name-only', '--no-renames', mergeBase, 'HEAD').split('\n').filter(Boolean);
  const deleted = git('diff', '--name-only', '--no-renames', '--diff-filter=D', mergeBase, 'HEAD').split('\n').filter(Boolean);
  const read = (rev: string, path: string) => {
    try {
      // A package.json the pull request adds is not at the base: git's error is no failure.
      return JSON.parse(execFileSync('git', ['show', `${rev}:${path}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const packages = repoPackages();
  const manifests = packages.map((p) => (p.dir === '.' ? 'package.json' : `${p.dir}/package.json`));
  const packageJsons = Object.fromEntries(
    changed.filter((f) => manifests.includes(f)).map((f) => [f, { before: read(mergeBase, f), after: read('HEAD', f) }]),
  );
  // The checkout is HEAD: its changesets as the pull request leaves them.
  const changesets = Object.fromEntries(changed.filter((f) => isChangeset(f) && !deleted.includes(f)).map((f) => [f, readFileSync(f, 'utf8')]));
  const why = missingChangeset(changed, { packageJsons, deleted, changesets, packages });
  if (why) {
    console.error(`${why}: run npm run changeset, pick each package it names, and commit the file it writes (AGENTS.md), or label the pull request "no changeset" if users see no change.`);
    process.exitCode = 1;
  } else console.log('changesets: ok');
}
