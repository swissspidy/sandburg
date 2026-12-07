/**
 * How the node runtime installs and starts a project, worked out from its files alone: the dev
 * script, the packages of a project with client/ and server/ packages, and the plan for an install
 * in the page (ADR 0018). No Node.js imports: the demo site's generator page bundles it.
 */
import { expandScript, frontendProxy, isTsRunner, nodeArgs, runnerPositionals } from './scripts.ts';
import { extraDependencies } from './install-rules.ts';
import { detectFramework, parsePackageJson } from '../../framework.ts';
import type { Project } from '../../types.ts';
import type { HostInstall } from './browser.ts';
import { planOf, type InstallPlan } from './local-packages.ts';
import { workspacePatterns } from '../../workspaces.ts';
import { unsupportedDependency } from './spec-guard.ts';

/**
 * How the project's dev (or start) script starts it: `node <file>` (or tsx/nodemon …), or a
 * package's CLI (vite, astro, …), following npm run / concurrently like a shell would, with the
 * environment variables its scripts set for it (`"serve": "PORT=4123 node server.js"`).
 */
export function startCommand(project: Project): { file?: string; bin?: string; argv: string[]; command: string; tsRunner: boolean; env?: Record<string, string>; execArgv?: string[] } | null {
  // A workspace package runs from its own directory, through the shell (devScript).
  if (project.app) return null;
  const scripts = project.packageJson?.scripts ?? {};
  const script = scripts.dev ?? scripts.start;
  if (script) {
    for (const leaf of expandScript(project.files, '', script)) {
      if (leaf.dir) continue; // another package's script: not this runtime's job
      const [cmd, ...args] = leaf.words;
      const env = Object.keys(leaf.env).length ? { env: leaf.env } : {};
      if (/^(node|nodemon|tsx|ts-node|ts-node-dev|esno)$/.test(cmd)) {
        const positional = runnerPositionals(cmd, args);
        // node's own options (`node -r dotenv/config --conditions=development server.js`): the program's execArgv.
        const options = cmd === 'node' ? nodeArgs(args).options : [];
        const execArgv = options.length ? { execArgv: options } : {};
        if (positional[0]) return { file: positional[0].replace(/^\.\//, ''), argv: positional.slice(1), command: leaf.command, tsRunner: isTsRunner(leaf.command), ...env, ...execArgv };
      } else if (/^[a-z@][\w@/.-]*$/i.test(cmd) && !/^(npm|npx|yarn|pnpm|bun|cd|echo|rm|cp|mkdir|concurrently|cross-env|env|exec)$/.test(cmd)) {
        return { bin: cmd, argv: args, command: leaf.command, tsRunner: false, ...env };
      }
    }
  }
  if (typeof project.packageJson?.main === 'string') return { file: project.packageJson.main.replace(/^\.\//, ''), argv: [], command: `node ${project.packageJson.main}`, tsRunner: false };
  return null;
}

/** The package in `dir` as a project of its own (a client/ or server/ package). */
export function subProject(project: Project, dir: string): Project {
  if (!dir) return project;
  const prefix = `${dir}/`;
  const files: Project['files'] = {};
  for (const [path, content] of Object.entries(project.files)) if (path.startsWith(prefix)) files[path.slice(prefix.length)] = content;
  let packageJson: Project['packageJson'] = null;
  try {
    packageJson = typeof files['package.json'] === 'string' ? parsePackageJson(files['package.json']) : null;
  } catch {
    // reported by npm at install
  }
  return { ...project, name: `${project.name}/${dir}`, files, packageJson, framework: detectFramework(files, packageJson) };
}

function shellQuote(arg: string): string {
  return /^[\w./:@+-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`;
}

export function devScript(project: Project): string | null {
  if (project.app) {
    // A workspace package (Project.app): its own dev or start script, in its directory.
    const app = subProject(project, project.app);
    const scripts = app.packageJson?.scripts ?? {};
    const name = scripts.dev !== undefined ? 'dev' : scripts.start !== undefined ? 'start' : null;
    const dir = shellQuote(project.app);
    if (name) return `npm --prefix ${dir} run ${name}`;
    return typeof app.packageJson?.main === 'string' ? `cd ${dir} && node ${shellQuote(app.packageJson.main)}` : null;
  }
  const scripts = project.packageJson?.scripts ?? {};
  return scripts.dev ?? scripts.start ?? null;
}

/**
 * Whether the dev script is one command in the project root that startCommand can start directly
 * (with the environment variables its scripts set: startCommand's env): anything else (several
 * commands, other packages' scripts, expansions, pipes, redirections, in the script or in one it
 * runs) runs through the runtime's shell, as npm runs it through sh.
 */
export function isSimple(project: Project, script: string): boolean {
  const leaves = expandScript(project.files, '', script);
  return leaves.length === 1 && leaves[0].dir === '' && !leaves[0].shell && !/^(concurrently|npm-run-all|run-p|run-s)\b/.test(script.trim());
}

/**
 * Directories (one level down) with a package.json of their own, installed as projects of their own:
 * not in a monorepo (its workspaces are installed with its root), and not a local package the root
 * links (`local`, installPlan's).
 */
export function packageDirs(project: Project, local: string[] = []): string[] {
  if (workspacePatterns(project.files, project.packageJson)) return [];
  return Object.keys(project.files)
    .map((p) => /^([^/]+)\/package\.json$/.exec(p)?.[1])
    .filter((d): d is string => !!d && d !== 'node_modules' && !d.startsWith('.') && !local.includes(d))
    .sort();
}

/**
 * The project as npm installs it at its root (installPlan, local-packages.ts): its registry
 * dependencies and its local packages', and its package-lock.json without their entries.
 */
export function rootInstall(project: Project, plan: InstallPlan): Project {
  const files: Project['files'] = plan.lockfile === null ? {} : { 'package-lock.json': plan.lockfile };
  return { ...project, files, packageJson: { ...project.packageJson, ...plan.root } };
}

/**
 * The installs beside the root's, each into its directory's node_modules: a local package's
 * dependencies in other versions than the root's (InstallPlan's nested), and the client/, server/ …
 * packages (packageDirs) as npm installs each in its directory, their `file:` packages linked from
 * anywhere in the project (installPlan's `at`). `links`: the root's and theirs.
 */
export function installParts(project: Project, plan: InstallPlan): { parts: { dir: string; install: Project }[]; links: Record<string, string> } {
  const parts: { dir: string; install: Project }[] = [];
  const dirs = packageDirs(project, plan.local);
  // One install per directory: a package that two packages link has the same dependencies.
  const add = (dir: string, install: Project) => {
    if (!parts.some((p) => p.dir === dir)) parts.push({ dir, install });
  };
  for (const { dir, dependencies, lockfile } of plan.nested) add(dir, { ...project, ...nestedInstall(dependencies, lockfile) });
  let links = plan.links;
  const own = new Map<string, Project>();
  const linked: { dir: string; install: Project }[] = [];
  // What a package linking one of the client/, server/ … packages installs for it (its peer
  // dependencies, which its own install leaves out), beside that package's own install.
  const extra = new Map<string, Record<string, string>>();
  for (const dir of dirs) {
    const sub = subProject(project, dir);
    const subPlan = planOf(project, dir, sub.packageJson);
    // A client/ or server/ package is installed on its own, as npm installs it: its git dependencies are not fetched.
    if (subPlan.git.length) throw unsupportedDependency(subPlan.git[0].name, subPlan.git[0].spec, `a dependency of ${dir}/, a package installed on its own; git dependencies are fetched for the project's root, its workspaces and its local packages`);
    own.set(dir, rootInstall(sub, subPlan));
    for (const n of subPlan.nested) {
      if (dirs.includes(n.dir)) extra.set(n.dir, { ...n.dependencies, ...extra.get(n.dir) });
      else linked.push({ dir: n.dir, install: { ...project, ...nestedInstall(n.dependencies, n.lockfile) } });
    }
    links = { ...subPlan.links, ...links };
  }
  for (const dir of dirs) {
    // Its own install (devDependencies, lockfile) whichever package links it, with what they add.
    let install = own.get(dir)!;
    const pkg = install.packageJson ?? {};
    const added = Object.entries(extra.get(dir) ?? {}).filter(([name]) => !Object.hasOwn(pkg.dependencies ?? {}, name) && !Object.hasOwn(pkg.devDependencies ?? {}, name));
    if (added.length) install = { ...install, packageJson: { ...pkg, dependencies: { ...Object.fromEntries(added), ...pkg.dependencies } } };
    if (Object.keys({ ...install.packageJson?.dependencies, ...install.packageJson?.devDependencies }).length) add(dir, install);
  }
  for (const l of linked) add(l.dir, l.install);
  return { parts, links };
}

/** A local package's own install (InstallPlan's nested): its dependencies, and its package-lock entries if the project has them. */
function nestedInstall(dependencies: Record<string, string>, lockfile: string | null): Pick<Project, 'files' | 'packageJson'> {
  return { files: lockfile === null ? {} : { 'package-lock.json': lockfile }, packageJson: { dependencies } };
}

/**
 * The file a binary of a package the project links (a workspace, a `file:` or git package) runs:
 * `node_modules/<name>/<bin>`, where the runtime puts the package's files; null if none provides it.
 * Linked packages are the project's own dependencies, so theirs come before an installed package's.
 */
export function linkedBin(project: Project, plan: InstallPlan, bin: string): string | null {
  for (const [link, dir] of Object.entries(plan.links)) {
    if (!/^node_modules\/(?:@[^/]+\/)?[^/]+$/.test(link)) continue;
    const text = project.files[`${dir}/package.json`];
    if (typeof text !== 'string') continue;
    try {
      const pkg = parsePackageJson<{ name?: unknown; bin?: unknown }>(text);
      const name = link.slice('node_modules/'.length);
      const file = typeof pkg.bin === 'string' ? (name.split('/').pop() === bin ? pkg.bin : null) : pkg.bin && typeof pkg.bin === 'object' ? (pkg.bin as Record<string, unknown>)[bin] : null;
      if (typeof file !== 'string') continue;
      const rel = file.replace(/^\.\//, '');
      if (rel.split('/').some((s) => s === '..' || s === '') || rel.startsWith('/')) continue;
      return `${link}/${rel}`;
    } catch {
      // not a package.json: the install reports it
    }
  }
  return null;
}

/** What the runtime needs to know of a project's local packages (links.ts' WORKSPACE_FILE), or nothing when it has none. */
export function workspaceInfo(plan: InstallPlan): Pick<HostInstall, 'links' | 'workspaces'> {
  return Object.keys(plan.links).length || Object.keys(plan.workspaces).length ? { links: plan.links, workspaces: plan.workspaces } : {};
}

/** A line for the run's log about the versions a pnpm-lock.yaml or yarn.lock decided, or null. */
export function pinnedNote(plan: InstallPlan): string | null {
  return plan.pinned ? `${plan.pinned}: dependencies installed at the versions it locks (no package-lock.json)` : null;
}

/**
 * An install the page does itself (opt-in, see browser-npm/install.ts): what to install for each
 * package of the project, and how to start it. Package binaries are found after the install.
 */
export function browserInstall(project: Project): HostInstall {
  const part = (dir: string, p: Pick<Project, 'files' | 'packageJson'>) => ({
    dir,
    packageJson: { dependencies: p.packageJson?.dependencies, devDependencies: p.packageJson?.devDependencies, overrides: p.packageJson?.overrides as Record<string, unknown> | undefined },
    lockfile: typeof p.files['package-lock.json'] === 'string' ? p.files['package-lock.json'] : null,
    extra: dir ? {} : extraDependencies(p),
  });
  const plan = planOf(project);
  // Git dependencies are fetched by the host (git-packages.ts), or by the embedder's fetcher in a page
  // that embeds the browser runtime (git-tree.ts, EmbedOptions.git); the page cannot fetch them itself.
  if (plan.git.length) throw unsupportedDependency(plan.git[0].name, plan.git[0].spec, 'git dependencies are fetched by the host, not in the page (sandburg/browser-runtime: give startProject a fetcher, EmbedOptions.git)');
  const others = installParts(project, plan);
  const parts = [part('', rootInstall(project, plan)), ...others.parts.map((p) => part(p.dir, p.install))];
  let start: HostInstall['start'] = null;
  if (project.framework !== 'next') {
    const cmd = startCommand(project);
    const script = devScript(project);
    if (cmd && (!script || isSimple(project, script))) {
      const linked = cmd.bin ? linkedBin(project, plan, cmd.bin) : null;
      const env = { ...(cmd.env ? { env: cmd.env } : {}), ...(cmd.execArgv ? { execArgv: cmd.execArgv } : {}) };
      start = cmd.bin && !linked ? { bin: cmd.bin, argv: cmd.argv, command: cmd.command, tsRunner: cmd.tsRunner, ...env } : { main: linked ?? cmd.file!, argv: cmd.argv, command: cmd.command, tsRunner: cmd.tsRunner, ...env };
    }
    else if (script) start = { shell: script, command: script, tsRunner: false };
  }
  const proxy = project.framework === 'next' ? [] : frontendProxy(project.files);
  // lockfile: set by the install in the page, to whether the lockfile decided the tree (or, here,
  // whether a pnpm-lock.yaml or yarn.lock pinned the versions).
  return { key: '', index: {}, resolved: {}, lockfile: plan.pinned !== null, start, proxy, browserInstall: parts, ...workspaceInfo({ ...plan, links: others.links }) };
}

/** A static site (index.html, no package.json): no packages, a file server (see browser.ts). */
export function staticInstall(): HostInstall {
  return { key: '', index: {}, resolved: {}, lockfile: false, start: { main: '.sandburg/start.js', argv: [], command: 'a static file server', tsRunner: false } };
}

/** What a run that installs in the page needs to know to install and start a project (the generator page). */
export function pageInstall(project: Project): HostInstall {
  return project.framework === 'static' ? staticInstall() : browserInstall(project);
}
