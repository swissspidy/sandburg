/**
 * A small POSIX-style shell for the node runtime: enough to run npm scripts and the commands they
 * start (`vite`, `concurrently "npm:server" "npm:client"`, `cd server && npm run dev`,
 * `PORT=4000 tsx watch src/index.ts`). Every program it runs is a Node program: `node`, a package
 * binary (node_modules/.bin, from the install's .sandburg-bins.json), or an npm/pnpm/yarn script,
 * which it expands (in a workspace package too: `npm -w`, `pnpm --filter`, `yarn workspace`). There
 * are no other programs in the browser; a command it cannot run exits with 127, as `sh` does for a
 * command it cannot find.
 *
 * Supported: `&&`, `||`, `;`, newlines, `&` (background), `( list )`, `# comments`,
 * `$VAR`/`${VAR}`/`${VAR:-word}` (and `-`, `=`, `:=`, `+`, `:+`), quotes, `NAME=value cmd`, `cd`,
 * `export`, `unset`, `echo`, `true`, `false`, `exit`, `sleep`, `cross-env`, `env`, `sh -c`/`bash -c`.
 * Redirections are parsed and ignored (`2>&1`, `>/dev/null`: the output all goes to the log; to or
 * from a file, with a note). Pipes are not: the left-hand command runs, in a subshell, and the rest is
 * dropped (with a note). `$( )` and here-documents (`<<`) are syntax errors here.
 */
import { parseWorkspace, WORKSPACE_FILE } from './links.ts';

export interface ShellHost {
  /** Starts a Node program; `onExit` runs once when it ends. */
  node(argv: string[], opts: { cwd: string; env: Record<string, string>; write: (fd: 1 | 2, text: string) => void; onExit: (code: number) => void }): { kill(): void };
  readFile(path: string): string | null;
  exists(path: string): boolean;
  write(fd: 1 | 2, text: string): void;
  onExit(code: number): void;
  /**
   * A step with more steps after it started (+1) or ended (-1): the script has commands still to
   * start (`tsc && node server.js` while tsc runs; `sleep 2 && vite`), see process-tree.ts.
   */
  stepsAhead?(delta: 1 | -1): void;
  /**
   * Runs the script synchronously (execSync): `node` calls onExit before it returns, and the shell
   * waits with `sleep` instead of a timer. Otherwise a builtin's end is a microtask, sleep a timer.
   */
  sync?: { sleep(ms: number): void };
}


/** A word's text and the parameters in it ($VAR, ${VAR:-word}): expanded when its command runs. */
type Part = string | { param: string };
interface Word {
  parts: Part[];
  /** Quoted, in part ('', "$X", \ ): a word even if it expands to nothing. */
  quoted: boolean;
}
type Token = { op: '&&' | '||' | ';' | '&' | '|' } | { redirect: string } | { word: Word } | { group: string };

/** A script sh would not run (exit 2), or that uses what this shell does not have. */
class ShellSyntaxError extends Error {}

/**
 * The } that ends the ${ whose { is at `open`: past a quoted or escaped one and those of a ${ } in
 * its word (${A:-"x}y"}, ${A:-${B:-1}}); -1 if there is none. A $( ) in it is not supported either.
 */
function braceEnd(s: string, open: number): number {
  let q: string | null = null;
  for (let j = open + 1; j < s.length; j++) {
    const c = s[j];
    if (q === "'") {
      if (c === "'") q = null;
    } else if (c === '\\') j++;
    else if (c === '"') q = q ? null : '"';
    else if (c === "'" && !q) q = "'";
    else if (c === '$' && s[j + 1] === '(') throw new ShellSyntaxError('command substitution $( ) is not supported in the browser runtime');
    else if (c === '$' && s[j + 1] === '{') {
      j = braceEnd(s, j + 1);
      if (j < 0) return -1;
    } else if (c === '}' && !q) return j;
  }
  return -1;
}

/** Splits a script into words, operators, redirections (`2>&1`, with its fd) and ( subshells ). */
function tokenize(script: string): Token[] {
  const tokens: Token[] = [];
  let parts: Part[] = [];
  let text = '';
  let quoted = false;
  let quote: string | null = null;
  const started = () => text !== '' || parts.length > 0 || quoted;
  const flush = () => {
    if (text) parts.push(text);
    if (parts.length || quoted) tokens.push({ word: { parts, quoted } });
    parts = [];
    text = '';
    quoted = false;
  };
  /** $VAR, ${VAR}, ${VAR:-word} at i: returns the index of its last character. */
  const param = (i: number): number => {
    if (script[i + 1] === '(') throw new ShellSyntaxError('command substitution $( ) is not supported in the browser runtime');
    let name: string;
    let end: number;
    if (script[i + 1] === '{') {
      end = braceEnd(script, i + 1);
      if (end < 0) {
        text += '$';
        return i;
      }
      name = script.slice(i + 2, end);
    } else {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(script.slice(i + 1));
      if (!m) {
        text += '$';
        return i;
      }
      name = m[0];
      end = i + name.length;
    }
    if (text) parts.push(text);
    text = '';
    parts.push({ param: name });
    return end;
  };
  /** The ) that closes the ( at `start`. */
  const close = (start: number): number => {
    let depth = 0;
    let q: string | null = null;
    // Whether the next character would start a word: only then does # begin a comment.
    let wordStart = true;
    for (let j = start; j < script.length; j++) {
      const ch = script[j];
      if (q) {
        if (ch === q) q = null;
        else if (ch === '\\' && q === '"') j++;
        continue;
      }
      if (ch === '#' && wordStart) {
        // A comment, to the end of the line: its ) is not the group's.
        while (j + 1 < script.length && script[j + 1] !== '\n') j++;
        continue;
      }
      if (ch === '\\' && script[j + 1] === '\n') {
        // A line continuation is removed: it neither starts nor ends a word.
        j++;
        continue;
      }
      wordStart = /[\s;&|()]/.test(ch);
      if (ch === "'" || ch === '"') q = ch;
      else if (ch === '\\') j++;
      else if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) return j;
    }
    throw new ShellSyntaxError('syntax error: "(" without a matching ")"');
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      else text += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && script[i + 1] === '\n') i++;
      else if (c === '\\' && /["\\$`]/.test(script[i + 1] ?? '')) text += script[++i];
      else if (c === '$') i = param(i);
      else text += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      quoted = true;
    } else if (c === '\\' && i + 1 < script.length) {
      // A backslash before a newline continues the line.
      if (script[++i] !== '\n') {
        text += script[i];
        quoted = true;
      }
    } else if (c === '$') i = param(i);
    else if (c === '#' && !started()) {
      // A comment, to the end of the line.
      while (i + 1 < script.length && script[i + 1] !== '\n') i++;
    } else if (c === '\n') {
      flush();
      // Ends a command; not after an operator (`a &&` and a newline goes on to the next line).
      const last = tokens.at(-1);
      if (last && ('word' in last || 'group' in last)) tokens.push({ op: ';' });
    } else if (/\s/.test(c)) flush();
    else if (c === '(') {
      if (started()) throw new ShellSyntaxError('syntax error near unexpected token "("');
      const end = close(i);
      const group = script.slice(i + 1, end);
      // Parsed now, as sh does: a syntax error in one that is skipped (`true || ( … )`) is one too.
      tokenize(group);
      tokens.push({ group });
      i = end;
    } else if (c === ')') throw new ShellSyntaxError('syntax error near unexpected token ")"');
    else if (c === '>' || c === '<' || (c === '&' && script[i + 1] === '>')) {
      // Digits right before it are the fd it redirects (2>&1, 2>/dev/null), not a word.
      const fd = !quoted && !parts.length && /^\d+$/.test(text) ? text : '';
      if (fd) text = '';
      flush();
      const op = /^(&>>|&>|>>|>&|>\||<&|<>|<<|>|<)/.exec(script.slice(i))![0];
      // Its lines would run as commands.
      if (op === '<<') throw new ShellSyntaxError('here-documents (<<) are not supported in the browser runtime');
      tokens.push({ redirect: fd + op });
      i += op.length - 1;
    } else if (c === '&' || c === '|' || c === ';') {
      flush();
      const two = script.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        tokens.push({ op: two });
        i++;
      } else if (two === '|&') {
        tokens.push({ op: '|' });
        i++;
      } else tokens.push({ op: c });
    } else text += c;
  }
  flush();
  return tokens;
}

/** A word as its command sees it, or null for an unquoted one that expands to nothing (sh drops it). */
function expand(word: Word, env: Record<string, string>, assign: (name: string, value: string) => void): string | null {
  let text = '';
  for (const p of word.parts) text += typeof p === 'string' ? p : parameter(p.param, env, assign);
  return text === '' && !word.quoted ? null : text;
}

/**
 * ${VAR}; ${VAR-word}: word if VAR is unset; ${VAR=word}: that, and VAR set to it; ${VAR+word}: word
 * if VAR is set. With a colon (${VAR:-word}), an empty VAR counts as unset.
 */
function parameter(expr: string, env: Record<string, string>, assign: (name: string, value: string) => void): string {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:(:?)([-=+])([^]*))?$/.exec(expr);
  if (!m) return '';
  const [, name, colon, op, word] = m;
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  if (!op) return value ?? '';
  const unset = value === undefined || (colon === ':' && value === '');
  // The word, its parameters expanded and its quotes removed (${PORT:-"a b"}).
  const text = () => {
    let out = '';
    let q: string | null = null;
    for (let i = 0; i < word.length; i++) {
      const c = word[i];
      if (q === "'") {
        if (c === "'") q = null;
        else out += c;
      } else if (c === '\\' && i + 1 < word.length && (!q || /["\\$`]/.test(word[i + 1]))) out += word[++i];
      else if (c === '"') q = q ? null : '"';
      else if (c === "'" && !q) q = "'";
      else if (c === '$' && word[i + 1] === '{' && braceEnd(word, i + 1) >= 0) {
        const end = braceEnd(word, i + 1);
        out += parameter(word.slice(i + 2, end), env, assign);
        i = end;
      } else {
        const m = c === '$' ? /^\$[A-Za-z_][A-Za-z0-9_]*/.exec(word.slice(i)) : null;
        if (!m) out += c;
        else {
          out += parameter(m[0].slice(1), env, assign);
          i += m[0].length - 1;
        }
      }
    }
    return out;
  };
  if (op === '+') return unset ? '' : text();
  if (value !== undefined && !unset) return value;
  const fallback = text();
  if (op === '=') assign(name, fallback);
  return fallback;
}

interface Step {
  words: Word[];
  /** A ( subshell )'s script, run instead of words. */
  group?: string;
  /** How this step joins the next: &&, ||, ; or & (background). */
  then: '&&' | '||' | ';' | '&';
  /** Its redirections (`2>&1`, `>` and the file), which the shell ignores. */
  redirects: { op: string; target: Word }[];
  /** Piped into a command, which is dropped (for a note). */
  piped: boolean;
}

function steps(tokens: Token[]): Step[] {
  const out: Step[] = [];
  const fresh = (): Step => ({ words: [], then: ';', redirects: [], piped: false });
  let step = fresh();
  // After a pipe, until the next operator: the commands it pipes into, dropped.
  let skipping = false;
  let redirect: string | null = null;
  for (const t of tokens) {
    if ('word' in t) {
      if (skipping) continue;
      if (redirect !== null) step.redirects.push({ op: redirect, target: t.word });
      else step.words.push(t.word);
      redirect = null;
    } else if ('redirect' in t) redirect = t.redirect;
    else if ('group' in t) {
      if (!skipping) step.group = t.group;
    } else if (t.op === '|') {
      step.piped = true;
      skipping = true;
    } else {
      step.then = t.op;
      out.push(step);
      step = fresh();
      skipping = false;
      redirect = null;
    }
  }
  if (step.words.length || step.group !== undefined || step.redirects.length) out.push(step);
  return out;
}


const SCRIPT_RUNNERS = /^(npm|pnpm|yarn|bun)$/;
/** Programs that run a script file under Node, with TypeScript or restarts: the runtime runs the file itself. */
const FILE_RUNNERS = /^(tsx|ts-node|ts-node-dev|ts-node-esm|esno|esr|node-dev|nodemon)$/;
const TS_RUNNERS = /^(tsx|ts-node|ts-node-dev|ts-node-esm|esno|esr)$/;
/** Their options that take a value. */
const RUNNER_VALUE_OPTS = /^(--exec|-e|-r|--require|--import|--loader|--env-file|-w|--watch|--ext|--ignore|-i|--delay|--signal|-x|--tsconfig|-P|--project|--watch-path|--include|--exclude|--ignore-watch|--clear-screen)$/;

/**
 * `tsx watch src/index.ts --port 1` → node src/index.ts --port 1 (with TypeScript for tsx and the
 * like). These tools hook Node's loaders and spawn watchers; the runtime compiles TypeScript itself.
 */
function fileRunner(cmd: string, args: string[]): { argv: string[]; typescript: boolean } | null {
  let k = 0;
  if (args[0] === 'watch' && (cmd === 'tsx' || cmd === 'esno')) k = 1;
  for (; k < args.length; k++) {
    const a = args[k];
    if (a === '--') {
      k++;
      break;
    }
    if (RUNNER_VALUE_OPTS.test(a)) k++;
    else if (!a.startsWith('-')) break;
  }
  const file = args[k];
  if (!file) return null;
  return { argv: ['node', file, ...args.slice(k + 1)], typescript: TS_RUNNERS.test(cmd) || /\.[cm]?tsx?$/.test(file) };
}

/** Runs a script; resolves nothing, reports through host.onExit. Returns a handle to stop it. */
export function runScript(script: string, cwd: string, env: Record<string, string>, host: ShellHost): { kill(): void } {
  const running = new Set<{ kill(): void }>();
  let killed = false;

  const join = (dir: string, rel: string) => {
    if (rel.startsWith('/')) return normalize(rel);
    return normalize(`${dir}/${rel}`);
  };

  /** The script a package manager command runs, or null. */
  const packageScript = (words: string[], dir: string): { scripts: [event: string, script: string][]; cwd: string } | { error: string } | null => {
    const [runner, ...rest] = words;
    let args = [...rest];
    let target = dir;
    const take = (flags: string[]) => {
      for (let i = 0; i < args.length; i++) {
        const a = args[i];
        for (const f of flags) {
          if (a === f && i + 1 < args.length) {
            target = join(dir, args[i + 1]);
            args.splice(i, 2);
            return;
          }
          if (a.startsWith(`${f}=`)) {
            target = join(dir, a.slice(f.length + 1));
            args.splice(i, 1);
            return;
          }
        }
      }
    };
    take(runner === 'npm' ? ['--prefix', '-C'] : runner === 'pnpm' ? ['--dir', '-C', '--prefix'] : ['--cwd', '--prefix']);
    // Every workspace (`npm run dev --workspaces`, `pnpm -r dev`) is not one script: not run here
    // (running the root's own script instead would start it again, and again).
    // The package manager's own arguments: those after `--` are the script's.
    const own = args.indexOf('--') < 0 ? args.length : args.indexOf('--');
    if (args.slice(0, own).some((a) => /^(--workspaces|-ws|-r|--recursive)$/.test(a))) return null;
    // A workspace by name or path: `npm -w web run dev`, `pnpm --filter web dev`, `yarn workspace web dev`.
    const flags = runner === 'npm' ? ['--workspace', '-w'] : runner === 'pnpm' ? ['--filter', '-F'] : [];
    // A script in several workspaces (`--filter web --filter api`) is not one script: not run here.
    const selectors: string[] = [];
    for (let i = 0; i < own; i++) {
      if (flags.includes(args[i])) selectors.push(`${args[i]} ${args[++i] ?? ''}`.trim());
      else if (flags.some((f) => args[i].startsWith(`${f}=`))) selectors.push(args[i]);
    }
    if (selectors.length > 1) return { error: `${runner} ${selectors.join(' ')}: several ${flags[0]} selectors are not supported in the browser runtime` };
    for (let i = 0; i < own; i++) {
      const a = args[i];
      const flag = flags.find((f) => a === f || a.startsWith(`${f}=`));
      const value = flag ? (a === flag ? args[i + 1] : a.slice(flag.length + 1)) : runner === 'yarn' && a === 'workspace' && i === 0 ? args[1] : undefined;
      if (value === undefined) continue;
      const as = `${runner} ${flag ?? 'workspace'} ${value}`;
      // pnpm's selectors beyond a name or a directory (`web...`, `./apps/*`, `@scope/*`, `!web`) pick
      // packages by the dependency graph or a pattern: not run here.
      if (runner === 'pnpm' && /\.\.\.|[*!^[\]]/.test(value)) return { error: `${as}: selectors other than a package name or a directory are not supported in the browser runtime` };
      const ws = workspace(value, target);
      if (!ws) return { error: `${as}: no workspace package "${value}"` };
      target = ws;
      args.splice(i, a === flag || a === 'workspace' ? 2 : 1);
      break;
    }
    // The package manager's flags, before the script's `--`: --ignore-scripts runs the script without its pre and post ones.
    const end = args.indexOf('--') < 0 ? args.length : args.indexOf('--');
    const ignoreScripts = args.slice(0, end).includes('--ignore-scripts');
    args = [...args.slice(0, end).filter((a) => !/^(--silent|-s|--if-present|--no-color|--loglevel=.*|--ignore-scripts)$/.test(a)), ...args.slice(end)];
    let name: string | undefined;
    if (args[0] === 'run' || args[0] === 'run-script') name = args[1];
    else if (args[0] === 'start' || args[0] === 'test' || args[0] === 'dev') name = args[0];
    else if (runner !== 'npm' && args[0] && !/^(install|i|add|exec|dlx|x)$/.test(args[0])) name = args[0];
    if (!name) return null;
    const idx = args[0] === 'run' || args[0] === 'run-script' ? 1 : 0;
    // npm takes the first `--` after the name only: a later one is the script's.
    const extra = args.slice(idx + 1);
    if (extra.includes('--')) extra.splice(extra.indexOf('--'), 1);
    const pkg = host.readFile(`${target}/package.json`);
    if (!pkg) return null;
    let scripts: Record<string, string> = {};
    try {
      scripts = (JSON.parse(pkg) as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      return null;
    }
    const body = Object.hasOwn(scripts, name) ? scripts[name] : name === 'start' ? 'node server.js' : undefined;
    if (!body) return null;
    const withArgs = extra.length ? `${body} ${extra.map(quote).join(' ')}` : body;
    // Its pre and post scripts, as npm runs them (each a script of its own, not joined with &&).
    const lifecycle = [
      [`pre${name}`, scripts[`pre${name}`]],
      [name, withArgs],
      [`post${name}`, scripts[`post${name}`]],
    ].filter((s): s is [string, string] => !!s[1] && (s[0] === name || !ignoreScripts));
    return { scripts: lifecycle, cwd: target };
  };

  /**
   * A workspace package's directory, by name (the project's workspace packages: links.ts'
   * WORKSPACE_FILE, from `dir` upwards) or by path; null if there is none.
   */
  const workspace = (value: string, dir: string): string | null => {
    for (let d = dir; ; d = d.slice(0, d.lastIndexOf('/')) || '/') {
      const info = parseWorkspace(host.readFile(`${d === '/' ? '' : d}/${WORKSPACE_FILE}`));
      // Its own entries only: `-w constructor` is not Object's.
      const rel = info && Object.hasOwn(info.packages, value) ? info.packages[value] : undefined;
      if (typeof rel === 'string') return join(d, rel);
      if (info) break;
      if (d === '/') break;
    }
    const path = join(dir, value.replace(/^\{(.*)\}$/, '$1'));
    return host.readFile(`${path}/package.json`) !== null ? path : null;
  };

  /**
   * A builtin's options (`-p`, `-vf`, up to `--`) among `allowed`, in order, and its other words; null
   * for another, as sh says.
   */
  const options = (name: string, args: string[], allowed: string): { flags: string[]; rest: string[] } | null => {
    const flags: string[] = [];
    let k = 0;
    for (; k < args.length && /^-./.test(args[k]); k++) {
      if (args[k] === '--') {
        k++;
        break;
      }
      for (const c of args[k].slice(1)) {
        if (!allowed.includes(c)) {
          host.write(2, `sh: ${name}: Illegal option -${c}\n`);
          return null;
        }
        flags.push(c);
      }
    }
    return { flags, rest: args.slice(k) };
  };

  /** node_modules/.bin/<name>, searched from `dir` upwards. */
  const bin = (name: string, dir: string): string | null => {
    for (let d = dir; ; d = d.slice(0, d.lastIndexOf('/')) || '/') {
      const index = host.readFile(`${d === '/' ? '' : d}/node_modules/.sandburg-bins.json`);
      if (index) {
        try {
          const bins = JSON.parse(index) as Record<string, string>;
          const rel = Object.hasOwn(bins, name) ? bins[name] : undefined;
          if (rel) return `${d === '/' ? '' : d}/${rel}`;
        } catch {
          // a broken index: keep looking
        }
      }
      if (d === '/') return null;
    }
  };

  /**
   * Runs one command with environment `env`; calls done(exit code). What it sets (A=1, export A) goes in
   * `scope`, the shell's variables, and `exported`, the names of those that are in the environment;
   * `unset`, those taken out of it that came in it (unset HOME). done's `exit`: the script ends there
   * (exit, a special builtin's error), as in sh.
   */
  const command = (input: string[], dir: string, env: Record<string, string>, scope: Record<string, string>, exported: Set<string>, unset: Set<string>, lastStatus: number, done: (code: number, cwd?: string, exit?: boolean) => void) => {
    const words = [...input];
    const assigned: Record<string, string> = {};
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      const w = words.shift()!;
      assigned[w.slice(0, w.indexOf('='))] = w.slice(w.indexOf('=') + 1);
    }
    const localEnv = { ...env, ...assigned };
    if (!words.length) {
      Object.assign(scope, assigned);
      return done(0);
    }
    const [cmd, ...args] = words;
    // On a special builtin, they stay set in the shell (A=1 export A), as in sh.
    if (/^(export|unset|:|exit)$/.test(cmd)) Object.assign(scope, assigned);
    const later = (code: number, newDir?: string, exit?: boolean) => (host.sync ? done(code, newDir, exit) : queueMicrotask(() => done(code, newDir, exit)));
    switch (cmd) {
      case 'cd': {
        // A HOME set in the script but not exported (HOME=/tmp; cd) counts too; with none (or an empty
        // one), cd stays where it is.
        const path = args[0] ?? localEnv.HOME ?? scope.HOME;
        if (!path) return later(0);
        const to = join(dir, path);
        if (!host.exists(to)) {
          host.write(2, `sh: cd: ${path}: No such file or directory\n`);
          return later(1);
        }
        return later(0, to);
      }
      case 'export': {
        const opts = options('export', args, 'pn');
        if (!opts) return later(2, undefined, true);
        // export -p: what is exported, as sh prints it (one not set yet, by name alone).
        if (opts.flags.includes('p')) {
          // With the values NAME=value before it gave them (A=1 export -p).
          const current = { ...env };
          for (const [n, v] of Object.entries(assigned)) if (Object.hasOwn(env, n) || exported.has(n)) current[n] = v;
          const names = [...new Set([...Object.keys(current), ...exported])].sort();
          host.write(1, names.map((n) => (Object.hasOwn(current, n) ? `export ${n}='${current[n].replace(/'/g, `'"'"'`)}'\n` : `export ${n}\n`)).join(''));
          return later(0);
        }
        const bad = opts.rest.find((a) => !/^[A-Za-z_][A-Za-z0-9_]*(=|$)/.test(a));
        if (bad !== undefined) {
          host.write(2, `sh: export: ${bad.split('=')[0]}: bad variable name\n`);
          return later(2, undefined, true);
        }
        // export A=1, or export A (with the value it has or will have); export -n A (bash's): no longer
        // exported, still set, even if it came in the environment.
        for (const a of opts.rest) {
          const eq = a.indexOf('=');
          const name = eq === -1 ? a : a.slice(0, eq);
          if (eq !== -1) scope[name] = a.slice(eq + 1);
          if (!opts.flags.includes('n')) exported.add(name);
          else {
            if (!Object.hasOwn(scope, name) && Object.hasOwn(env, name)) scope[name] = env[name];
            exported.delete(name);
            unset.add(name);
          }
        }
        return later(0);
      }
      case 'unset': {
        // unset A, unset -v A: the variable, and its place in the environment. unset -f: a function, and
        // there are none. The last of them counts (unset -fv A unsets A), as in dash.
        const opts = options('unset', args, 'fv');
        if (!opts) return later(2, undefined, true);
        if (opts.flags.lastIndexOf('f') > opts.flags.lastIndexOf('v')) return later(0);
        for (const name of opts.rest) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
            host.write(2, `sh: unset: ${name}: bad variable name\n`);
            return later(2, undefined, true);
          }
          delete scope[name];
          exported.delete(name);
          unset.add(name);
        }
        return later(0);
      }
      case 'echo':
        host.write(1, `${args.join(' ')}\n`);
        return later(0);
      case 'true':
      case ':':
        return later(0);
      case 'false':
        return later(1);
      case 'exit': {
        if (args[0] === undefined) return later(lastStatus, undefined, true);
        if (!/^[+-]?\d+$/.test(args[0])) {
          host.write(2, `sh: exit: ${args[0]}: numeric argument required\n`);
          return later(2, undefined, true);
        }
        const raw = args[0].startsWith('+') ? args[0].slice(1) : args[0];
        return later(Number(((BigInt(raw) % 256n) + 256n) % 256n), undefined, true);
      }
      case 'sleep': {
        const seconds = sleepSeconds(args);
        if (typeof seconds === 'string') {
          host.write(2, `sleep: ${seconds}\nTry 'sleep --help' for more information.\n`);
          return later(1);
        }
        if (host.sync) {
          host.sync.sleep(seconds * 1000);
          return done(0);
        }
        // Stopped with the script (kill): its timer would keep the process busy, and the script "starting", until it ran out.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const sleeping = {
          kill: () => {
            // The global one, as the setTimeout below is: the program's timers, in the runtime.
            if (timer !== undefined) globalThis.clearTimeout(timer);
            running.delete(sleeping);
            done(143);
          },
        };
        running.add(sleeping);
        // Past setTimeout's range (sleep inf): waits until killed.
        if (seconds * 1000 > 2 ** 31 - 1) return;
        timer = setTimeout(() => {
          running.delete(sleeping);
          done(0);
        }, seconds * 1000);
        return;
      }
      case 'env':
        // With no command, it prints the environment it would run one with, and sets nothing (env A=1).
        if (args.every((a) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(a))) {
          const vars = { ...localEnv };
          for (const a of args) vars[a.slice(0, a.indexOf('='))] = a.slice(a.indexOf('=') + 1);
          host.write(1, Object.entries(vars).map(([n, v]) => `${n}=${v}\n`).join(''));
          return later(0);
        }
        return command(args, dir, localEnv, { ...scope }, new Set(exported), new Set(unset), lastStatus, done);
      case 'cross-env':
        return command(args, dir, localEnv, { ...scope }, new Set(exported), new Set(unset), lastStatus, done);
      case 'sh':
      case 'bash':
      case '/bin/sh':
      case '/bin/bash':
        if (args[0] === '-c' && args[1] !== undefined) return sequence(args[1], dir, localEnv, (code) => done(code));
        break;
    }
    if (SCRIPT_RUNNERS.test(cmd)) {
      if (cmd === 'npm' && args[0] === 'exec') return command(args.slice(1).filter((a) => a !== '--' && !/^(-y|--yes)$/.test(a)), dir, localEnv, { ...scope }, new Set(exported), new Set(unset), lastStatus, done);
      if ((cmd === 'pnpm' || cmd === 'yarn') && (args[0] === 'exec' || args[0] === 'dlx')) return command(args.slice(1), dir, localEnv, { ...scope }, new Set(exported), new Set(unset), lastStatus, done);
      // `bun x vite` is bunx; `--bun` (run it with Bun instead of Node) has no meaning here.
      if (cmd === 'bun' && args[0] === 'x') return command(args.slice(1).filter((a) => a !== '--bun' && a !== '--'), dir, localEnv, { ...scope }, new Set(exported), new Set(unset), lastStatus, done);
      const target = packageScript(words, dir);
      if (target && 'error' in target) {
        host.write(2, `sh: ${target.error}\n`);
        return later(1);
      }
      if (target) {
        // Each only if the one before succeeded: a post script after its script's success. The next
        // starts when one's foreground commands end, as npm's sh exits then (`predev: node watch.js &
        // node setup.js`); the command ends once their background commands have ended too.
        let pending = 0;
        let result: number | null = null;
        const end = () => {
          if (result !== null && pending === 0) done(result);
        };
        const lifecycle = (k: number, code: number): void => {
          if (code !== 0 || k >= target.scripts.length) {
            result = code;
            return end();
          }
          const [event, script] = target.scripts[k];
          let advanced = false;
          const advance = (c: number) => {
            if (advanced) return;
            advanced = true;
            lifecycle(k + 1, c);
          };
          pending++;
          const scriptEnv = { ...localEnv, npm_lifecycle_event: event, INIT_CWD: localEnv.INIT_CWD ?? dir };
          sequence(script, target.cwd, scriptEnv, (c) => {
            pending--;
            advance(c);
            end();
          }, advance);
        };
        return lifecycle(0, 0);
      }
      host.write(2, `sh: ${words.join(' ')}: package manager commands other than running scripts are not available in the browser runtime\n`);
      return later(127);
    }
    if (cmd === 'npx' || cmd === 'bunx') {
      const rest = args.filter((a) => !/^(-y|--yes|--no-install|-q|--quiet|--bun)$/.test(a));
      return command(rest, dir, localEnv, { ...scope }, new Set(exported), new Set(unset), lastStatus, done);
    }
    let argv: string[] | null = null;
    const runner = FILE_RUNNERS.test(cmd) ? fileRunner(cmd, args) : null;
    if (runner) {
      argv = runner.argv;
      if (runner.typescript) localEnv.SANDBURG_TS_RUNNER = '1';
    } else if (cmd === 'node' || cmd.endsWith('/node')) argv = ['node', ...args];
    else if (/^\.{0,2}\//.test(cmd) && /\.[cm]?[jt]s$/.test(cmd)) argv = ['node', join(dir, cmd), ...args];
    else {
      const script = bin(cmd, dir);
      if (script) argv = ['node', script, ...args];
    }
    if (!argv) {
      host.write(2, `sh: ${cmd}: not found (only Node programs run in the browser runtime)\n`);
      return later(127);
    }
    // Ended already when node() returns, if the shell runs synchronously.
    let ended = false;
    let handle: { kill(): void } | undefined;
    handle = host.node(argv, {
      cwd: dir,
      env: localEnv,
      write: (fd, text) => host.write(fd, text),
      onExit: (code) => {
        ended = true;
        if (handle) running.delete(handle);
        done(code);
      },
    });
    if (!ended) running.add(handle);
  };

  /**
   * Runs a whole script; `done` gets the last foreground command's code, once its background commands
   * have ended too; `foreground` gets it as soon as its foreground commands have.
   */
  const sequence = (text: string, dir: string, env: Record<string, string>, done: (code: number) => void, foreground?: (code: number) => void, parent?: { vars: Record<string, string>; exported: Set<string> }) => {
    let list: Step[];
    try {
      list = steps(tokenize(text));
    } catch (error) {
      if (!(error instanceof ShellSyntaxError)) throw error;
      host.write(2, `sh: ${error.message}\n`);
      return host.sync ? done(2) : queueMicrotask(() => done(2));
    }
    // What the script itself sets (A=1, export B=2), over `env` for each command after it: not a copy
    // of `env`, which would undo what a list is run with (NODE_ENV=production npm run serve). Its own:
    // a ( subshell ), sh -c or npm script sets nothing in the shell that runs it. A ( subshell ) starts
    // with its shell's variables; sh -c and an npm script, with the environment only.
    const scope: Record<string, string> = { ...parent?.vars };
    // Which of them commands get in their environment, as in sh: those exported (export A, export
    // B=2) or that came in it; a bare A=1 is for $A only.
    const exported = new Set(parent?.exported);
    // Those that came in it and were unset (or export -n'd): not in it again, unless exported.
    const unset = new Set<string>();
    const environment = (vars: Record<string, string>, names: Set<string>, gone: Set<string>) => {
      const out = { ...env };
      for (const name of gone) delete out[name];
      for (const [name, value] of Object.entries(vars)) if (names.has(name) || (Object.hasOwn(env, name) && !gone.has(name))) out[name] = value;
      return out;
    };
    let cwd = dir;
    let last = 0;
    let background = 0;
    let finished = false;
    let reachedEnd = false;
    const finish = (code: number) => {
      if (finished) return;
      finished = true;
      done(code);
    };
    const next = (i: number, skip: boolean) => {
      if (killed) return finish(143);
      if (i >= list.length) {
        // A script ends when its background commands (a & b) end too, as `wait` would.
        reachedEnd = true;
        foreground?.(last);
        if (background === 0) finish(last);
        return;
      }
      const step = list[i];
      if (skip) return next(i + 1, step.then === '&&' ? last !== 0 : step.then === '||' ? last === 0 : false);
      // Expanded now, with what the commands before set (`export X=1 && node a.js $X`).
      const vars: Record<string, string> = { ...env };
      for (const name of unset) delete vars[name];
      Object.assign(vars, scope);
      // A background command's own (${PORT:=8000} &, X=1 &) and a piped one's (export X=1 | cat): each
      // runs in a subshell, as in sh.
      const subshell = step.then === '&' || step.piped;
      const own = subshell ? { ...scope } : scope;
      const ownExported = subshell ? new Set(exported) : exported;
      const ownUnset = subshell ? new Set(unset) : unset;
      const assign = (name: string, value: string) => (own[name] = vars[name] = value);
      // NAME=value words before the command expand after its other words, as in dash, and in turn, each
      // with those before it (A=1 B=$A cmd); a ${A:=x} in them sets A for the command alone if it is one
      // of them (A= B=${A:=2} cmd), else in the shell.
      let n = step.words.findIndex((w) => !(typeof w.parts[0] === 'string' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.parts[0])));
      if (n < 0) n = step.words.length;
      const rest = step.words.slice(n).map((w) => expand(w, vars, assign));
      const prefix = { ...vars };
      const temporary = new Set<string>();
      for (const w of step.words.slice(0, n)) {
        const text = expand(w, prefix, (name, value) => {
          prefix[name] = value;
          if (!temporary.has(name)) assign(name, value);
        })!;
        const name = text.slice(0, text.indexOf('='));
        prefix[name] = text.slice(text.indexOf('=') + 1);
        temporary.add(name);
      }
      const words = [...[...temporary].map((name) => `${name}=${prefix[name]}`), ...rest].filter((w) => w !== null);
      for (const r of step.redirects) {
        const target = expand(r.target, vars, assign) ?? '';
        // To another fd (2>&1) or /dev/null: the output all goes to the log anyway.
        if (/[<>]&$/.test(r.op) || target === '/dev/null') continue;
        host.write(2, r.op.includes('<') && r.op !== '<>' ? `sh: redirection from ${target} is not supported\n` : `sh: redirection to ${target} is not supported; the output goes to the log\n`);
      }
      if (step.piped) host.write(2, `sh: pipes are not supported; running "${step.group !== undefined ? `(${step.group})` : words.join(' ')}" alone\n`);
      const childEnv = environment(own, ownExported, ownUnset);
      const run = (then: (code: number, newDir?: string, exit?: boolean) => void) =>
        step.group !== undefined ? sequence(step.group, cwd, childEnv, (code) => then(code), undefined, { vars: own, exported: ownExported }) : command(words, cwd, childEnv, own, ownExported, ownUnset, last, then);
      if (step.then === '&') {
        background++;
        run(() => {
          background--;
          // Only once the foreground commands are done too (`node seed.js & vite` runs until vite ends).
          if (reachedEnd && background === 0) finish(killed ? 143 : last);
        });
        return next(i + 1, false);
      }
      const ahead = i < list.length - 1;
      if (ahead) host.stepsAhead?.(1);
      run((code, newDir, exit) => {
        if (ahead) host.stepsAhead?.(-1);
        last = code;
        // Not a piped cd's (cd dist | cat), in its subshell; nor a piped exit, which ends that alone.
        if (newDir && !step.piped) cwd = newDir;
        if (exit && !step.piped) return next(list.length, false);
        next(i + 1, step.then === '&&' ? code !== 0 : step.then === '||' ? code === 0 : false);
      });
    };
    next(0, false);
  };

  sequence(script, cwd, env, (code) => host.onExit(code));
  return {
    kill() {
      killed = true;
      for (const r of running) r.kill();
    },
  };
}

/**
 * How long `sleep` waits, in seconds, as GNU sleep reads its arguments (the sum of each, a number with
 * an optional s, m, h or d), or the error it reports.
 */
function sleepSeconds(args: string[]): number | string {
  if (!args.length) return 'missing operand';
  let total = 0;
  for (const a of args) {
    // Units in lower case only; inf in any case; hexadecimal (fractions, binary exponents) as strtod reads it.
    const m = /^\+?(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|0[xX](?:[0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?|[iI][nN][fF](?:[iI][nN][iI][tT][yY])?)([smhd]?)$/.exec(a);
    if (!m) return `invalid time interval '${a}'`;
    total += number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as '' | 's' | 'm' | 'h' | 'd'];
  }
  return total;
}

/** A number as strtod reads sleep's: decimal, inf, or hexadecimal with a fraction and a binary exponent (0x1.8p-1). */
function number(text: string): number {
  if (/^inf/i.test(text)) return Infinity;
  const hex = /^0[xX]([0-9a-fA-F]*)\.?([0-9a-fA-F]*)(?:[pP]([+-]?\d+))?$/.exec(text);
  if (!hex) return Number(text);
  return parseInt(`${hex[1]}${hex[2]}` || '0', 16) * 2 ** (Number(hex[3] ?? 0) - 4 * hex[2].length);
}

function quote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}
