/**
 * What a push to main releases (.github/workflows/release.yml): each package of the repository
 * (sandburg at the root, then the root package.json's other workspaces) whose package.json names a
 * version with no tag yet. sandburg's tag is `v<version>`, as before the workspace packages;
 * theirs is `<name>@<version>`, as Changesets names them. A package at 0.0.0 has never been
 * versioned: its first changeset versions it, and the release after that publishes it.
 *
 *   node scripts/release-plan.ts   # prints the plan as JSON
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** A package to release. */
export interface Release {
  /** The package's directory, relative to the repository: `.` for sandburg. */
  dir: string;
  name: string;
  version: string;
  /** The git tag (and GitHub release) of this version. */
  tag: string;
}

/** The git tag of a package's version. */
export function tagOf(name: string, version: string): string {
  return name === 'sandburg' ? `v${version}` : `${name}@${version}`;
}

/**
 * The workspace packages' directories, from the root package.json's `workspaces` (without `.`, the
 * root itself), sorted. Not every directory under packages/ is one: go-wasi and next-turbopack-wasi
 * are built and released by workflows of their own.
 */
export function workspaceDirs(root = ROOT): string[] {
  const { workspaces = [] } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { workspaces?: string[] };
  return workspaces.filter((w) => w !== '.' && w !== './').map((w) => w.replace(/^\.\//, '').replace(/\/$/, '')).sort();
}

/** The repository's packages, sandburg first: directory, name, version, private. */
export function packages(root = ROOT): { dir: string; name: string; version: string; private: boolean }[] {
  const dirs = ['.', ...workspaceDirs(root)];
  return dirs.map((dir) => {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8')) as { name: string; version: string; private?: boolean };
    return { dir, name: pkg.name, version: pkg.version, private: pkg.private === true };
  });
}

/** The packages whose version `hasTag` does not know, leaving out private and never-versioned (0.0.0) ones. */
export function releasePlan(hasTag: (tag: string) => boolean, root = ROOT): Release[] {
  return packages(root)
    .filter((p) => !p.private && p.version !== '0.0.0')
    .map((p) => ({ dir: p.dir, name: p.name, version: p.version, tag: tagOf(p.name, p.version) }))
    .filter((r) => !hasTag(r.tag));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const hasTag = (tag: string) => {
    try {
      execFileSync('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: ROOT, stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  console.log(JSON.stringify(releasePlan(hasTag)));
}
