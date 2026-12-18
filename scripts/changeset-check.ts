/**
 * A pull request that changes what a package does (src/, bin/, a workspace package's src/ (the root
 * package.json's workspaces), or a package.json's dependencies, exports, bin or engines) adds or edits a
 * changeset in .changeset/. A change to tests, docs, CI or
 * scripts needs none. CI runs it on pull requests; the label "no changeset" opts a change out
 * (a refactor, or a follow-up to a changeset not yet released). It runs in its own workflow
 * (.github/workflows/changeset.yml), again when that label is added or removed.
 *
 *   node scripts/changeset-check.ts <base-ref>   # e.g. origin/main
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workspaceDirs } from './release-plan.ts';

const PACKAGE_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'exports', 'bin', 'engines', 'files'] as const;

type PackageJsonChange = { before: Record<string, unknown>; after: Record<string, unknown> };

const WORKSPACES = workspaceDirs();
/** The published package.json files: the root's and each workspace package's. */
const isPackageJson = (f: string) => f === 'package.json' || WORKSPACES.some((w) => f === `${w}/package.json`);
/** A published package's sources: sandburg's src/ and bin/, and each workspace package's src/. */
const isSource = (f: string) => /^(src|bin)\//.test(f) || WORKSPACES.some((w) => f.startsWith(`${w}/src/`));

/**
 * Why `changed` (repo-relative paths: added, modified and deleted) needs a changeset, or undefined when
 * it needs none or has one. `packageJsons` holds each changed published package.json before and
 * after, by path. `deleted` are the paths of `changed` the pull request removes: a removed changeset
 * is no release note, a removed source file still changes the package.
 */
export function missingChangeset(changed: string[], packageJsons: Record<string, PackageJsonChange> = {}, deleted: string[] = []): string | undefined {
  if (changed.some((f) => /^\.changeset\/(?!README\.md$)[^/]+\.md$/.test(f) && !deleted.includes(f))) return undefined;
  const code = changed.filter(isSource);
  if (code.length) return `${code.length} source file(s) changed (${code.slice(0, 3).join(', ')}${code.length > 3 ? ', …' : ''})`;
  for (const path of changed.filter(isPackageJson)) {
    const change = packageJsons[path];
    if (!change) continue;
    const fields = PACKAGE_FIELDS.filter((k) => JSON.stringify(change.before[k]) !== JSON.stringify(change.after[k]));
    if (fields.length) return `${path}'s ${fields.join(', ')} changed`;
  }
  return undefined;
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
  const packageJsons = Object.fromEntries(
    changed.filter(isPackageJson).map((f) => [f, { before: read(mergeBase, f), after: read('HEAD', f) }]),
  );
  const why = missingChangeset(changed, packageJsons, deleted);
  if (why) {
    console.error(`${why}, and no changeset: run npm run changeset and commit the file it writes (AGENTS.md), or label the pull request "no changeset" if users see no change.`);
    process.exitCode = 1;
  } else console.log('changesets: ok');
}
