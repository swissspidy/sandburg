/**
 * Checks the relative links in the README, the other community files (CONTRIBUTING.md, SECURITY.md,
 * CODE_OF_CONDUCT.md) and docs/: each must name a file or directory that is there and, with a
 * #fragment into a Markdown file, one of its headings (as GitHub makes their anchors). Links to other
 * sites are not fetched. It also checks the commands they name (`npm run x`, `node scripts/x.ts`) are
 * there. test/unit/doc-links.test.ts runs it.
 *
 *   node scripts/doc-links.ts [file.md …]   # default: those files, where they exist, and docs/**\/*.md
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');

/** The Markdown files whose links are checked, relative to the repository. */
export function docFiles(): string[] {
  const walk = (dir: string): string[] =>
    readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.md') ? [join(dir, e.name)] : []));
  const root = ['README.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md'].filter((f) => existsSync(join(ROOT, f)));
  return [...root, ...walk('docs')];
}

/** GitHub's anchor for a heading: lower case, punctuation but `-` and `_` dropped, spaces to `-`. */
export function slug(heading: string): string {
  return heading
    .replace(/`/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** The anchors of a Markdown file's headings (outside code blocks), with GitHub's -1, -2 for repeats. */
export function anchors(markdown: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  let fence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    const m = !fence && /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = slug(m[1]);
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

/** The link targets of a Markdown file (inline links, images and reference definitions), outside code. */
export function links(markdown: string): string[] {
  const text = markdown.replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, '').replace(/`[^`\n]*`/g, '');
  const inline = [...text.matchAll(/\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)].map((m) => m[1]);
  const definitions = [...text.matchAll(/^ {0,3}\[[^\]\n]+\]:\s*<?([^\s>]+)>?/gm)].map((m) => m[1]);
  return [...inline, ...definitions];
}

/** Broken links in `files` (relative to the repository), as "file: target (why)". */
export function brokenLinks(files: string[] = docFiles()): string[] {
  const broken: string[] = [];
  for (const file of files) {
    const markdown = readFileSync(join(ROOT, file), 'utf8');
    for (const target of links(markdown)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const [path, fragment] = target.split('#', 2) as [string, string | undefined];
      const abs = path ? resolve(ROOT, dirname(file), decodeURIComponent(path)) : join(ROOT, file);
      if (!abs.startsWith(ROOT) || !existsSync(abs)) {
        broken.push(`${file}: ${target} (no ${relative(ROOT, abs)})`);
        continue;
      }
      if (fragment === undefined || !abs.endsWith('.md') || statSync(abs).isDirectory()) continue;
      if (!anchors(readFileSync(abs, 'utf8')).has(fragment)) broken.push(`${file}: ${target} (no heading #${fragment})`);
    }
  }
  return broken;
}

/** The docs that tell a contributor (or an agent) what to run in this repository. ADRs are records of
 * their day, and the user guides' `npm run dev` is the app's: they are not checked for commands. */
const CONTRIBUTOR_DOCS = ['AGENTS.md', 'CONTRIBUTING.md', 'docs/development.md', 'docs/testing.md', 'docs/architecture.md', '.github/pull_request_template.md'];

/**
 * Commands the contributor docs name that are not there: `npm run <script>` without that script in package.json,
 * and `node <file>` or `node --test … <file>` (a repository path) without that file. Code blocks and
 * inline code both count: that is where commands are written.
 */
export function brokenCommands(files: string[] = CONTRIBUTOR_DOCS): string[] {
  const scripts = Object.keys((JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts);
  const broken: string[] = [];
  for (const file of files) {
    if (!existsSync(join(ROOT, file))) continue;
    const markdown = readFileSync(join(ROOT, file), 'utf8');
    for (const m of markdown.matchAll(/\bnpm run ([a-z][\w:-]*)/g)) if (!scripts.includes(m[1])) broken.push(`${file}: npm run ${m[1]} (no such script in package.json)`);
    for (const m of markdown.matchAll(/\bnode (?:--[\w-]+(?:=\S+)? )*((?:scripts|test|bin|evals|lint)\/[\w./-]+\.(?:ts|js))\b/g))
      if (!existsSync(join(ROOT, m[1]))) broken.push(`${file}: node ${m[1]} (no such file)`);
  }
  return broken;
}

// Not import.meta.main, which needs Node.js 24.2: the package supports every Node.js 24.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const files = process.argv.length > 2 ? process.argv.slice(2) : undefined;
  const broken = [...brokenLinks(files), ...brokenCommands(files ?? undefined)];
  for (const b of broken) console.error(b);
  console.log(broken.length ? `${broken.length} broken links or commands` : 'no broken links or commands');
  process.exitCode = broken.length ? 1 : 0;
}
