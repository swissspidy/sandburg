/**
 * How a project's dev scripts start it (ADR 0009, 0014): the commands they run,
 * the packages they run them in, and the routes between a front end and its
 * backend.
 *
 * Typical shapes of generated apps:
 * - one package.json: "dev": "concurrently \"vite\" \"node server/index.js\""
 *   (or npm:server/npm:client, npm-run-all, run-p, `&`);
 * - client/ and server/ packages started from the root, or from each other;
 * - Vite's server.proxy sending /api to http://localhost:3001, or the front
 *   end calling http://localhost:3001 directly (CORS).
 *
 * Pure: it reads only the project files.
 */
import { FRAMEWORKS, parsePackageJson } from '../../framework.ts';
import { workspaceDirs } from '../../workspaces.ts';
import { NODE_VALUE_FLAGS } from '../../node-runtime/names.ts';
import type { FileTree, PackageJson } from '../../types.ts';

type Files = Record<string, string | Uint8Array | { base64: string }>;

/**
 * The environment of the programs a run starts, here and in the Docker reference: a developer's
 * machine, not CI. CI=1 changes what dev servers do (the Angular CLI turns its build cache off: its
 * rebuilds took 4-6x as long), so telemetry, analytics prompts and update checks are turned off by
 * their own switches instead (FRAMEWORKS' quietEnv, and the common ones).
 */
export const DEV_ENV: Record<string, string> = {
  ...Object.assign({}, ...Object.values(FRAMEWORKS).map((f) => f.quietEnv)),
  DO_NOT_TRACK: '1',
  NO_UPDATE_NOTIFIER: '1',
};

export interface ProxyRule {
  /** Path prefix (Vite matches keys starting with ^ as regular expressions). */
  prefix: string;
  regex?: string;
  port: number;
  /** Prefix removed by a `rewrite: (p) => p.replace(/^\/api/, '')` option. */
  strip?: string;
}

const CONCURRENTLY_VALUE_OPTS = /^(-n|--names|-c|--prefix-colors|-p|--prefix|-l|--prefix-length|-t|--timestamp-format|-m|--max-processes|-s|--success|--restart-tries|--restart-after|--default-input-target|--kill-signal|--passthrough-arguments-separator)$/;
/** Those of nodemon, tsx, ts-node and ts-node-dev; they take node's too (NODE_VALUE_FLAGS). */
const RUNNER_VALUE_OPTS = /^(--watch-path|--exec|-e|--ext|--ignore|-i|--delay|--signal|-x|--tsconfig|-P|--project|-C|--compiler|-O|--compiler-options)$/;
const FRONTEND_DIRS = ['', 'client', 'frontend', 'web', 'app', 'ui'];
/** Other packages a root without a dev script may start its front end from. */
const OTHER_DIRS = ['server', 'backend', 'api'];

const text = (files: Files, path: string) => {
  const v = files[path];
  return typeof v === 'string' ? v : null;
};

function readPackage(files: Files, dir: string): { scripts: Record<string, string>; main?: string; name?: string } | null {
  const raw = text(files, dir ? `${dir}/package.json` : 'package.json');
  if (!raw) return null;
  try {
    const pkg = parsePackageJson<{ scripts?: Record<string, string>; main?: string; name?: string }>(raw);
    return { scripts: pkg.scripts ?? {}, main: pkg.main, name: pkg.name };
  } catch {
    return null;
  }
}

/** Splits a shell-ish command line into words, keeping quoted strings together. */
export function splitWords(command: string): string[] {
  return tokens(command).map((t) => t.word);
}

/** The words of a command line and where each starts: `PORT="a b"` is one word, quotes removed. */
function tokens(command: string): { word: string; start: number }[] {
  const out: { word: string; start: number }[] = [];
  for (const m of command.matchAll(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"']+|["'])+/g)) {
    let word = '';
    for (const part of m[0].matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|([^"']+|["'])/g)) word += part[1] !== undefined ? part[1].replace(/\\(.)/g, '$1') : (part[2] ?? part[3]);
    out.push({ word, start: m.index });
  }
  return out;
}

/**
 * Whether a command uses what only a shell does: expansions (`$PORT`, backticks) and escapes (`a\\ b`),
 * not in single quotes; pipes and redirections, not in quotes. Run directly, they would be the
 * program's arguments.
 */
function needsShell(command: string): boolean {
  let open: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (open === "'") {
      if (c === "'") open = null;
    } else if (c === '$' || c === '`' || c === '\\') return true;
    else if (open === '"') {
      if (c === '"') open = null;
    } else if (c === '"' || c === "'") open = c;
    else if (c === '|' || c === '<' || c === '>') return true;
  }
  return false;
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

interface Leaf {
  dir: string;
  words: string[];
  /** The command from its program on: its environment assignments are in `env`. */
  command: string;
  /** What `PORT=3001 node …` or `cross-env NODE_ENV=… npm run x` set for it, here or in a script that runs it. */
  env: Record<string, string>;
  /** Whether it, or a script that runs it, uses what only a shell does (needsShell). */
  shell: boolean;
}

/** Expands a script into the leaf commands it starts, following npm run, concurrently, npm-run-all and cd. */
export function expandScript(files: Files, dir: string, command: string, depth = 0, inherited: Pick<Leaf, 'env' | 'shell'> = { env: {}, shell: false }): Leaf[] {
  if (depth > 8) return [];
  const leaves: Leaf[] = [];
  let cwd = dir;
  // A variable a part sets on its own (`PORT=4123; node server.js`) is the shell's: it reaches the
  // commands after it only if exported already, so they run through the shell, as sh runs them.
  let assigned = false;
  // `a && b`, `a & b`, `a; b`, `a\nb`: every part runs (sequentially or in the background), without splitting inside quotes.
  const parts = splitCommands(command).map((s) => s.trim()).filter(Boolean);
  const multi = parts.length > 1;
  for (const part of parts) {
    const toks = tokens(part);
    // Environment assignments (PORT=3001 node …) and cross-env: what they start gets them.
    const env = { ...inherited.env };
    let at = 0;
    const assignments = () => {
      for (let m; at < toks.length && (m = ASSIGNMENT.exec(toks[at].word)); at++) env[m[1]] = toks[at].word.slice(m[0].length);
    };
    assignments();
    // `env PORT=1 node …`, `exec node …`: the command they run. With options (`env -u X`, `exec -a`), the shell's.
    let unusual = false;
    for (let w; (w = toks[at]?.word) === 'cross-env' || w === 'env' || w === 'exec'; ) {
      if (toks[at + 1]?.word.startsWith('-')) {
        unusual = true;
        break;
      }
      at++;
      if (w !== 'exec') assignments();
    }
    if (at === toks.length) {
      assigned ||= at > 0 && !/^(cross-env|env|exec)$/.test(toks[0].word);
      continue;
    }
    const words = toks.slice(at).map((t) => t.word);
    const ctx = { env, shell: inherited.shell || multi || assigned || unusual || needsShell(part) };
    const recurse = (d: string, script: string, extraShell = false) => expandScript(files, d, script, depth + 1, extraShell ? { ...ctx, shell: true } : ctx);
    const [cmd, ...args] = words;
    if (cmd === 'cd' && args[0]) {
      cwd = joinDir(cwd, args[0]);
      continue;
    }
    if (cmd === 'npx' || cmd === 'bunx' || ((cmd === 'pnpm' || cmd === 'yarn') && args[0] === 'exec') || (cmd === 'bun' && args[0] === 'x')) {
      const rest = (cmd === 'npx' || cmd === 'bunx' ? args : args.slice(1)).filter((a) => !/^(-y|--yes|--bun)$/.test(a));
      leaves.push(...recurse(cwd, rest.map(quote).join(' ')));
      continue;
    }
    const viaNode = nodeRun(cmd, args);
    if (viaNode) {
      const scripts = readPackage(files, cwd)?.scripts;
      const script = scripts?.[viaNode.script];
      const hasHooks = !!scripts && (Object.hasOwn(scripts, `pre${viaNode.script}`) || Object.hasOwn(scripts, `post${viaNode.script}`));
      if (script) leaves.push(...recurse(cwd, [script, ...viaNode.args.map(quote)].join(' '), hasHooks));
      continue;
    }
    const run = npmRun(cmd, args);
    if (run) {
      const target = run.workspace !== undefined ? workspaceDir(files, cwd, run.workspace) : run.prefix ? joinDir(cwd, run.prefix) : cwd;
      const scripts = target === null ? undefined : readPackage(files, target)?.scripts;
      const script = scripts?.[run.script];
      const hasHooks = !!scripts && (Object.hasOwn(scripts, `pre${run.script}`) || Object.hasOwn(scripts, `post${run.script}`));
      if (script && target !== null) leaves.push(...recurse(target, [script, ...run.args.map(quote)].join(' '), hasHooks));
      continue;
    }
    if (cmd === 'concurrently') {
      // Flags are skipped; those that take a value (-n api,web) skip it too, unless written as --opt=value.
      const commands: string[] = [];
      for (let k = 0; k < args.length; k++) {
        if (CONCURRENTLY_VALUE_OPTS.test(args[k])) k++;
        else if (!args[k].startsWith('-')) commands.push(args[k]);
      }
      for (const arg of commands) {
        if (arg.startsWith('npm:') || arg.startsWith('yarn:') || arg.startsWith('pnpm:')) {
          const name = arg.slice(arg.indexOf(':') + 1);
          const scripts = readPackage(files, cwd)?.scripts ?? {};
          for (const key of Object.keys(scripts).filter((k) => (name.endsWith('*') ? k.startsWith(name.slice(0, -1)) : k === name))) {
            leaves.push(...recurse(cwd, scripts[key]));
          }
        } else leaves.push(...recurse(cwd, arg));
      }
      continue;
    }
    if (cmd === 'npm-run-all' || cmd === 'run-p' || cmd === 'run-s' || cmd === 'npm-run-all2') {
      const scripts = readPackage(files, cwd)?.scripts ?? {};
      for (const name of args.filter((a) => !a.startsWith('-'))) {
        const pattern = new RegExp(`^${name.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*\*?/g, '.*')}$`);
        for (const key of Object.keys(scripts).filter((s) => pattern.test(s))) leaves.push(...recurse(cwd, scripts[key]));
      }
      continue;
    }
    leaves.push({ dir: cwd, words, command: part.slice(toks[at].start), ...ctx });
  }
  return leaves;
}

function quote(word: string): string {
  return word === '' || /[\s;&|#]/.test(word) ? JSON.stringify(word) : word;
}

/**
 * `npm run x`, `npm start`, `npm --prefix server run dev`, `yarn x`, `pnpm x`, `pnpm --dir server x`,
 * and in a workspace package: `npm run x -w web`, `pnpm --filter web x`, `yarn workspace web x`.
 */
function npmRun(cmd: string, args: string[]): { script: string; args: string[]; prefix?: string; workspace?: string } | null {
  if (cmd !== 'npm' && cmd !== 'yarn' && cmd !== 'pnpm' && cmd !== 'bun') return null;
  let prefix: string | undefined;
  let workspace: string | undefined;
  const rest: string[] = [];
  /** The script's arguments: what follows `--` (`npm run serve -- --port 4123`). */
  let extra: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--prefix' || a === '-C' || a === '--dir' || a === '--cwd') prefix = args[++i];
    else if (a.startsWith('--prefix=') || a.startsWith('--dir=') || a.startsWith('--cwd=')) prefix = a.slice(a.indexOf('=') + 1);
    else if (((cmd === 'npm' && (a === '-w' || a === '--workspace')) || (cmd === 'pnpm' && (a === '-F' || a === '--filter'))) && i + 1 < args.length) workspace = args[++i];
    else if ((cmd === 'npm' && a.startsWith('--workspace=')) || (cmd === 'pnpm' && a.startsWith('--filter='))) workspace = a.slice(a.indexOf('=') + 1);
    // Every workspace's script is not one script (shell.ts does not run it either).
    else if (/^(--workspaces|-ws|-r|--recursive)$/.test(a)) return null;
    else if (a === '--') {
      extra = args.slice(i + 1);
      break;
    }
    else if (cmd === 'yarn' && a === 'workspace' && !rest.length && i + 1 < args.length) workspace = args[++i];
    else if (!a.startsWith('-')) rest.push(a);
  }
  if (!rest.length) return null;
  if (rest[0] === 'run' || rest[0] === 'run-script') return rest[1] ? { script: rest[1], args: [...rest.slice(2), ...extra], prefix, workspace } : null;
  if (rest[0] === 'start' || rest[0] === 'dev' || cmd !== 'npm') return { script: rest[0], args: [...rest.slice(1), ...extra], prefix, workspace };
  return null;
}

/**
 * `node --run x [-- args]` (`--run=x`): the package's script x with the arguments, as npm run runs
 * it. Only among node's own options: `node server.js --run fast` runs server.js, `node -e …` its code.
 */
function nodeRun(cmd: string, args: string[]): { script: string; args: string[] } | null {
  if (cmd !== 'node') return null;
  const { options, rest } = nodeArgs(args);
  let script: string | undefined;
  for (let i = 0; i < options.length; i++) {
    const a = options[i];
    if (/^(-e|--eval|-p|--print)$/.test(a) || /^--(eval|print)=/.test(a)) return null;
    if (a === '--run') script = options[++i];
    else if (a.startsWith('--run=')) script = a.slice('--run='.length);
    else if (NODE_VALUE_FLAGS.has(a)) i++;
  }
  return script ? { script, args: rest } : null;
}

/** `node [options] [--] [entry args…]`: node's own options (with their values), and what follows them. */
export function nodeArgs(args: string[]): { options: string[]; rest: string[] } {
  const options: string[] = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') {
      i++;
      break;
    }
    if (!a.startsWith('-') || a === '-') break;
    options.push(a);
    if (NODE_VALUE_FLAGS.has(a) && i + 1 < args.length) options.push(args[++i]);
  }
  return { options, rest: args.slice(i) };
}

/** A workspace package's directory, by name or by path (from `cwd`), or null if the project has none such. */
function workspaceDir(files: Files, cwd: string, value: string): string | null {
  for (const dir of workspaceDirs(files as FileTree, rootPackage(files))) {
    if (readPackage(files, dir)?.name === value) return dir;
  }
  const path = joinDir(cwd, value.replace(/^\{(.*)\}$/, '$1'));
  return readPackage(files, path) ? path : null;
}

function rootPackage(files: Files): PackageJson | null {
  try {
    return parsePackageJson<PackageJson | null>(text(files, 'package.json') ?? 'null');
  } catch {
    return null;
  }
}

function joinDir(base: string, rel: string): string {
  const parts = base ? base.split('/') : [];
  for (const p of rel.split('/')) {
    if (!p || p === '.') continue;
    if (p === '..') parts.pop();
    else parts.push(p);
  }
  return parts.join('/');
}

/** Whether a command runs its entry with a TypeScript runner (tsx, ts-node, …) rather than plain node. */
export function isTsRunner(command: string): boolean {
  const words = splitWords(command).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w) && w !== 'cross-env' && w !== 'npx' && w !== 'bunx');
  return /^(tsx|ts-node|ts-node-dev|ts-node-esm|esno|esr)$/.test(words[0] ?? '') || (words[0] === 'nodemon' && /\.[cm]?ts$/.test(words[words.length - 1] ?? ''));
}

/**
 * What a runner's arguments leave once its flags, their values and tsx's `watch` are taken out: the
 * entry file, then the program's own arguments (`node -r dotenv/config server.js 3000` → server.js, 3000).
 */
export function runnerPositionals(cmd: string, args: string[]): string[] {
  // node's options end at its entry: what follows is the program's (`node server.js --port 3000`).
  if (cmd === 'node') return nodeArgs(args).rest;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === 'watch' && positional.length === 0 && (cmd === 'tsx' || cmd === 'esno')) continue;
    // Flags that take a value. --watch names a path for nodemon and ts-node-dev; for the others it
    // is node's own switch.
    // nodemon's -C is --on-change-only.
    const runner = cmd !== 'node' && (RUNNER_VALUE_OPTS.test(a) || (/^(-w|--watch)$/.test(a) && /^(nodemon|ts-node-dev|node-dev)$/.test(cmd)));
    if ((NODE_VALUE_FLAGS.has(a) || runner) && !(cmd === 'nodemon' && a === '-C')) {
      i++;
      continue;
    }
    if (a.startsWith('-')) continue;
    positional.push(a);
  }
  return positional;
}

function isVite(leaf: Leaf): boolean {
  return leaf.words[0] === 'vite' && leaf.words[1] !== 'build' && leaf.words[1] !== 'preview';
}

/**
 * Vite's proxy rules (server.proxy) of the project's front end: the package whose dev script runs
 * Vite (the root's, or what it starts in client/, frontend/, …), else the directory with an index.html.
 */
export function frontendProxy(files: Files): ProxyRule[] {
  const leaves: Leaf[] = [];
  for (const dir of ['', ...FRONTEND_DIRS.slice(1), ...OTHER_DIRS]) {
    const pkg = readPackage(files, dir);
    if (!pkg) continue;
    const script = pkg.scripts.dev ?? pkg.scripts.start;
    if (script) leaves.push(...expandScript(files, dir, script));
    if (dir === '' && leaves.length) break; // the root's dev script says how the project starts
  }
  const frontend = leaves.find(isVite)?.dir ?? FRONTEND_DIRS.find((d) => text(files, d ? `${d}/index.html` : 'index.html') !== null) ?? '';
  return readViteProxy(files, frontend);
}

/** server.proxy from vite.config: string targets and { target, rewrite } objects pointing at localhost. */
export function readViteProxy(files: Files, frontend: string): ProxyRule[] {
  const prefix = frontend ? `${frontend}/` : '';
  const name = ['vite.config.ts', 'vite.config.js', 'vite.config.mts', 'vite.config.mjs', 'vite.config.cts', 'vite.config.cjs'].find((n) => typeof files[prefix + n] === 'string');
  const config = name ? text(files, prefix + name) : null;
  if (!config) return [];
  const start = /\bproxy\s*:\s*\{/.exec(config);
  if (!start) return [];
  const body = balanced(config, start.index + start[0].length - 1);
  const rules: ProxyRule[] = [];
  // Top-level keys of the proxy object and their values.
  const keyRe = /(?:^|[,{\s])(['"`])((?:\\.|(?!\1).)+)\1\s*:\s*|(?:^|[,{\s])([\w$]+)\s*:\s*/g;
  let depth = 0;
  for (let i = 1; i < body.length - 1; i++) {
    const c = body[i];
    if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') depth--;
    if (depth !== 0) continue;
    keyRe.lastIndex = i;
    const m = keyRe.exec(body);
    if (!m || m.index !== i) continue;
    const key = m[2] ?? m[3];
    let j = m.index + m[0].length;
    let value: string;
    if (body[j] === '{') {
      value = balanced(body, j);
    } else {
      const end = body.slice(j).search(/,\s*(['"`\w$])|\s*}$/);
      value = body.slice(j, end === -1 ? body.length : j + end);
    }
    i = j + value.length - 1;
    const target = /(?:target\s*:\s*)?(?:[^'"`]*\|\|\s*)?(['"`])((?:https?|wss?):\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d+)[^'"`]*)\1/.exec(value);
    if (!target) continue;
    const rewrite = /rewrite\s*:[^]*?\.replace\(\s*\/\^?((?:\\\/|[^/])+)\/\w*\s*,\s*(['"`])\2\s*\)/.exec(value);
    rules.push({
      prefix: key.startsWith('^') ? '' : key,
      regex: key.startsWith('^') ? key : undefined,
      port: Number(target[3]),
      strip: rewrite ? rewrite[1].replace(/\\\//g, '/').replace(/^\^/, '') : undefined,
    });
  }
  return rules;
}

/** The text of the bracketed expression starting at `open`. */
function balanced(text: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '{' || c === '(' || c === '[') depth++;
    else if (c === '}' || c === ')' || c === ']') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  return text.slice(open);
}

/** Splits a shell command line on `&&`, `||`, `;`, and `&` outside single/double quotes and backslash escapes. */
function splitCommands(command: string): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let cur = '';
  let wordStart = true;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      cur += c;
      if (quote === '"' && c === '\\' && i + 1 < command.length) cur += command[++i];
      else if (c === quote) quote = null;
      wordStart = false;
      continue;
    }
    if (c === '\\') {
      cur += c;
      if (i + 1 < command.length) cur += command[++i];
      wordStart = false;
      continue;
    }
    if (c === '#' && wordStart) {
      const nl = command.indexOf('\n', i + 1);
      if (nl < 0) break;
      i = nl - 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      wordStart = false;
      continue;
    }
    if (c === ';' || c === '\n') {
      parts.push(cur);
      cur = '';
      wordStart = true;
    } else if (c === '&') {
      parts.push(cur);
      cur = '';
      if (command[i + 1] === '&') i++;
      wordStart = true;
    } else if (c === '|' && command[i + 1] === '|') {
      parts.push(cur);
      cur = '';
      i++;
      wordStart = true;
    } else {
      cur += c;
      wordStart = /\s/.test(c);
    }
  }
  parts.push(cur);
  return parts;
}

/** Whether a request path goes to the backend under `rule`, and the path it gets there. */
export function matchProxy(rules: ProxyRule[], path: string): { rule: ProxyRule; path: string } | null {
  for (const rule of rules) {
    let hit = false;
    if (rule.regex) {
      try {
        hit = new RegExp(rule.regex).test(path);
      } catch {
        hit = false;
      }
    } else {
      hit = path.startsWith(rule.prefix);
    }
    if (!hit) continue;
    let out = path;
    if (rule.strip && out.startsWith(rule.strip)) out = out.slice(rule.strip.length) || '/';
    if (!out.startsWith('/')) out = `/${out}`;
    return { rule, path: out };
  }
  return null;
}
