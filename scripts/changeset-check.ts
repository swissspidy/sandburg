/**
 * A pull request that changes what the package does (src/, bin/, or package.json's dependencies,
 * exports, bin or engines) adds or edits a changeset in .changeset/. A change to tests, docs, CI or
 * scripts needs none. CI runs it on pull requests; the label "no changeset" opts a change out
 * (a refactor, or a follow-up to a changeset not yet released).
 *
 *   node scripts/changeset-check.ts <base-ref>   # e.g. origin/main
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PACKAGE_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies', 'exports', 'bin', 'engines', 'files'] as const;

/** Why `changed` (repo-relative paths) needs a changeset, or undefined when it needs none or has one. */
export function missingChangeset(changed: string[], packageJson?: { before: Record<string, unknown>; after: Record<string, unknown> }): string | undefined {
  if (changed.some((f) => /^\.changeset\/(?!README\.md$)[^/]+\.md$/.test(f))) return undefined;
  const code = changed.filter((f) => /^(src|bin)\//.test(f));
  if (code.length) return `${code.length} file(s) under src/ or bin/ changed (${code.slice(0, 3).join(', ')}${code.length > 3 ? ', …' : ''})`;
  if (packageJson && changed.includes('package.json')) {
    const fields = PACKAGE_FIELDS.filter((k) => JSON.stringify(packageJson.before[k]) !== JSON.stringify(packageJson.after[k]));
    if (fields.length) return `package.json's ${fields.join(', ')} changed`;
  }
  return undefined;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const base = process.argv[2] ?? 'origin/main';
  const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8' });
  const mergeBase = git('merge-base', base, 'HEAD').trim();
  const changed = git('diff', '--name-only', mergeBase, 'HEAD').split('\n').filter(Boolean);
  const read = (rev: string) => {
    try {
      return JSON.parse(git('show', `${rev}:package.json`)) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const why = missingChangeset(changed, { before: read(mergeBase), after: read('HEAD') });
  if (why) {
    console.error(`${why}, and no changeset: run npm run changeset and commit the file it writes (CONTRIBUTING.md#changesets), or label the pull request "no changeset" if users see no change.`);
    process.exitCode = 1;
  } else console.log('changesets: ok');
}
