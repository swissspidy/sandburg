/**
 * A monorepo's workspaces, from its files alone: the package directories that a root package.json's
 * `workspaces` (npm, yarn) or a pnpm-workspace.yaml `packages` list names (ADR 0064). No Node.js
 * imports: project loading, the host's install plan and the page's use it.
 */
import { parseYaml } from './yaml-lite.ts';
import type { FileTree, PackageJson } from './types.ts';

/**
 * The workspace globs of a project's root (npm's and yarn's `workspaces`, as a list or as
 * `{ packages }`, and pnpm-workspace.yaml's `packages`), or null when the root declares none.
 */
export function workspacePatterns(files: FileTree, pkg: PackageJson | null): string[] | null {
  const out: string[] = [];
  let declared = false;
  const ws = pkg?.workspaces;
  const list = Array.isArray(ws) ? ws : ws && typeof ws === 'object' ? (ws as { packages?: unknown }).packages : undefined;
  if (Array.isArray(list)) {
    declared = true;
    out.push(...list.filter((p): p is string => typeof p === 'string'));
  }
  const yaml = files['pnpm-workspace.yaml'];
  if (typeof yaml === 'string') {
    // pnpm 10 writes one for its settings alone (onlyBuiltDependencies): without `packages`, it
    // declares no workspaces.
    const doc = parseYaml(yaml);
    const packages = doc && typeof doc === 'object' && !Array.isArray(doc) ? doc.packages : undefined;
    if (Array.isArray(packages)) {
      declared = true;
      out.push(...packages.filter((p): p is string => typeof p === 'string'));
    }
  }
  return declared ? out : null;
}

/**
 * Matches a directory path against a workspace glob (`*` one segment, `**` any number, `?` one
 * character) in O(glob * dir) time without RegExp backtracking.
 */
function matchesGlob(dir: string, glob: string): boolean {
  const clean = glob.replace(/^\.\//, '').replace(/\/+$/, '');
  const len = dir.length;
  // dp[j] is 1 when the prefix of `clean` processed so far matches dir.slice(0, j).
  const dp = new Uint8Array(len + 1);
  dp[0] = 1;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (c === '*' && clean[i + 1] === '*') {
      if (clean[i + 2] === '/') {
        // `**/`: zero or more non-empty path segments, each followed by `/`.
        for (let j = 0; j < len; j++) {
          if (!dp[j]) continue;
          const slash = dir.indexOf('/', j);
          if (slash > j) dp[slash + 1] = 1;
        }
        i += 2;
      } else {
        // `**`: any sequence of characters (including `/`).
        let first = -1;
        for (let j = 0; j <= len; j++) {
          if (dp[j]) {
            first = j;
            break;
          }
        }
        if (first < 0) return false;
        dp.fill(1, first);
        i += 1;
      }
    } else if (c === '*') {
      for (let j = 0; j < len; j++) {
        if (dp[j] && dir[j] !== '/') dp[j + 1] = 1;
      }
    } else if (c === '?') {
      let any = false;
      for (let j = len; j >= 1; j--) {
        const ok = dp[j - 1] && dir[j - 1] !== '/' ? 1 : 0;
        dp[j] = ok;
        if (ok) any = true;
      }
      dp[0] = 0;
      if (!any) return false;
    } else {
      let any = false;
      for (let j = len; j >= 1; j--) {
        const ok = dp[j - 1] && dir[j - 1] === c ? 1 : 0;
        dp[j] = ok;
        if (ok) any = true;
      }
      dp[0] = 0;
      if (!any) return false;
    }
  }
  return dp[len] === 1;
}

/** Whether `dir` (project-relative, no trailing slash) is one of the workspaces `patterns` name. */
export function isWorkspace(dir: string, patterns: string[]): boolean {
  if (!dir || dir.split('/').some((s) => s === 'node_modules' || s === '..' || s === '.')) return false;
  let member = false;
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (matchesGlob(dir, p.slice(1))) member = false;
    } else if (matchesGlob(dir, p)) member = true;
  }
  return member;
}

/** The workspace directories of a project (those with a package.json), sorted; [] for a project without workspaces. */
export function workspaceDirs(files: FileTree, pkg: PackageJson | null): string[] {
  const patterns = workspacePatterns(files, pkg);
  if (!patterns) return [];
  return Object.keys(files)
    .map((p) => /^(.+)\/package\.json$/.exec(p)?.[1])
    // Never Sandburg's own files (a git dependency it fetched into .sandburg/git/), whatever a glob matches.
    .filter((d): d is string => !!d && !d.split('/').includes('.sandburg') && isWorkspace(d, patterns))
    .sort();
}
