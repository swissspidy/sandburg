/**
 * child_process for the node runtime. Running `node` (process.execPath, `node`, fork()) starts another
 * runtime in a nested Web Worker, as worker_threads does (threads.ts): it shares the file system, its
 * output goes to the child's stdout/stderr (or this process's, with stdio 'inherit'), fork() and an
 * 'ipc' stdio entry give it process.send(), and servers it starts are reachable like this process's
 * (ThreadHost.relay). CLIs relaunch themselves this way, e.g. with `--conditions=development`.
 * Other commands (`shell: true`, sh -c, npm scripts, package binaries such as `vite` or `tsx`) run
 * in the runtime's shell (shell.ts), whose programs are all Node programs; git or a C compiler
 * cannot run in the browser, and such a command exits with 127. A WebAssembly program (wasip1) given
 * by its path runs through a launcher that is the child's Node program (wasi-program.ts, ADR 0077).
 *
 * execSync, spawnSync and execFileSync run the same commands while this thread blocks: the shell
 * runs here, synchronously, and each Node program it starts (or the one given) runs in a child
 * runtime that this thread serves through shared memory until it exits (sync-child.ts).
 */
import { EventEmitter } from 'events';
import { inspect } from './builtins/inspect.ts';
import { Readable, Writable } from 'stream';
import { dropEvalScript, liveRuntimes, startRuntime, writeEvalScript, type ThreadHost } from './threads.ts';
import { SIGNALS, timers } from './builtins/process.ts';
import { cloningEnv } from './env-clone.ts';
import { UNHANDLED_REJECTIONS, type UnhandledRejections } from './uncaught.ts';
import { runScript } from './shell.ts';
import { devScriptRunning, shellStepsAhead } from './process-tree.ts';
import { serveSyncChild, syncChannel, type SyncEnd } from './sync-child.ts';
import type { ThreadInit, ToWorker } from './messages.ts';
import { NODE_VALUE_FLAGS } from './names.ts';
import { isWasm, wasiLauncher } from './wasi-program.ts';

const notSupported = (what: string) => Object.assign(new Error(`${what} is not available in the browser runtime`), { code: 'ENOSYS', errno: -38 });

type Stdio = 'pipe' | 'inherit' | 'ignore' | 'ipc' | 'overlapped' | null | undefined | number | object;
interface SpawnOptions {
  cwd?: string | URL;
  env?: Record<string, string | undefined>;
  stdio?: Stdio | Stdio[];
  shell?: boolean | string;
  execArgv?: string[];
  execPath?: string;
  silent?: boolean;
  signal?: AbortSignal;
  encoding?: string;
  /** A command of a shell script: report it when it fails (see ChildProcessHost.reportExit). */
  sandburgCommand?: boolean;
  /** The dev script, run by the program Sandburg starts for it, which only waits on it (see process-tree.ts). */
  sandburgDevScript?: boolean;
}

/** A command line split into words (quotes and backslash escapes, as a POSIX shell would). */
function splitCommand(line: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: string | null = null;
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < line.length) word += line[++i];
      else word += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      has = true;
    } else if (c === '\\' && i + 1 < line.length) {
      word += line[++i];
      has = true;
    } else if (/\s/.test(c)) {
      if (word || has) words.push(word);
      word = '';
      has = false;
    } else word += c;
  }
  if (word || has) words.push(word);
  return words;
}

const isNode = (cmd: string, execPath: string) => cmd === execPath || /(^|\/)node(\.exe)?$/.test(cmd);

interface NodeCommand {
  execArgv: string[];
  /** -v or --version among node's options: it prints its version and exits, whatever else it was given. */
  version: boolean;
  script: string | null;
  evalCode: string | null;
  args: string[];
}

/** Splits `node [options] [script | -e code] [args]`. */
function parseNodeArgs(argv: string[]): NodeCommand {
  const execArgv: string[] = [];
  let i = 0;
  let evalCode: string | null = null;
  let version = false;
  const isVersion = (a: string) => a === '-v' || a === '--version';
  for (; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      i++;
      break;
    }
    if (!a.startsWith('-') || a === '-') break;
    if (a === '-e' || a === '--eval' || a === '-p' || a === '--print') {
      if (i + 1 >= argv.length) {
        execArgv.push(a);
        break;
      }
      const code = argv[++i];
      evalCode = a === '-p' || a === '--print' ? `console.log(eval(${JSON.stringify(code)}))` : code;
      execArgv.push(a, code);
      i++;
      // Options still follow the code until the first argument (`node -e code -v`).
      for (let j = i; j < argv.length && argv[j].startsWith('-') && argv[j] !== '--'; j++) if (isVersion(argv[j])) version = true;
      break;
    }
    if (isVersion(a)) version = true;
    execArgv.push(a);
    if (NODE_VALUE_FLAGS.has(a) && i + 1 < argv.length) execArgv.push(argv[++i]);
  }
  if (evalCode !== null) return { execArgv, version, script: null, evalCode, args: argv.slice(i) };
  return { execArgv, version, script: argv[i] ?? null, evalCode: null, args: argv.slice(i + 1) };
}

/** The script `--run x` (`--run=x`) among node's options names, or null. */
function runScriptName(execArgv: string[]): string | null {
  let name: string | null = null;
  for (let i = 0; i < execArgv.length; i++) {
    if (execArgv[i] === '--run') name = execArgv[++i] ?? null;
    else if (execArgv[i].startsWith('--run=')) name = execArgv[i].slice('--run='.length);
    else if (NODE_VALUE_FLAGS.has(execArgv[i])) i++;
  }
  return name || null;
}

/** --conditions, --require/--import and --unhandled-rejections from node's options (and NODE_OPTIONS). */
export function nodeOptions(execArgv: string[], env: Record<string, string>) {
  const all = [...splitCommand(env.NODE_OPTIONS ?? ''), ...execArgv];
  const conditions: string[] = [];
  // Node loads every --require before any --import.
  const requires: string[] = [];
  const imports: string[] = [];
  let unhandledRejections: UnhandledRejections = 'throw';
  /** The options without a value it was given (--no-warnings, --trace-deprecation, …). */
  const flags: string[] = [];
  for (let i = 0; i < all.length; i++) {
    const a = all[i];
    const eq = a.indexOf('=');
    const [flag, inline] = a.startsWith('--') && eq > 0 ? [a.slice(0, eq), a.slice(eq + 1)] : a.startsWith('-C') && a.length > 2 ? ['-C', a.slice(2)] : [a, undefined];
    const value = () => inline ?? all[++i];
    if (flag === '-C' || flag === '--conditions') conditions.push(value());
    else if (flag === '-r' || flag === '--require') requires.push(value());
    else if (flag === '--import') imports.push(value());
    else if (flag === '--unhandled-rejections') {
      const mode = value() as UnhandledRejections;
      if (UNHANDLED_REJECTIONS.includes(mode)) unhandledRejections = mode;
    } else if (NODE_VALUE_FLAGS.has(flag) && inline === undefined) i++;
    else if (flag.startsWith('--') && inline === undefined) flags.push(flag);
  }
  return { conditions, preload: [...requires, ...imports], unhandledRejections, flags };
}

export interface ChildProcessHost extends ThreadHost {
  execPath(): string;
  /** A command a shell script ran (a dev script's server, say) exited with an error. */
  reportExit?(info: { command: string; code: number; stderr: string }): void;
  /**
   * Starts the runtime of a synchronous child process, whose channel `sync` this thread then serves
   * (sync-child.ts); null if it cannot be started now. kill() ends it.
   */
  spawnSync?(init: ThreadInit, sync: SharedArrayBuffer): { kill(): void } | null;
}

interface SyncOptions extends SpawnOptions {
  input?: string | ArrayBufferView;
  timeout?: number;
  maxBuffer?: number;
  killSignal?: string | number;
  argv0?: string;
}

/** spawnSync's result, in Node's order of keys. */
interface SyncResult {
  error?: Error;
  status: number | null;
  signal: string | null;
  output: (string | Buffer | null)[] | null;
  pid: number;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
}

/** What `spawn(file, args, options)` runs: a shell script, a Node program, or nothing (the REPL). */
type Plan = { argv: string[]; cwd: string; env: Record<string, string>; stdio: Stdio[] } & ({ kind: 'shell'; script: string } | { kind: 'node'; init: ThreadInit } | { kind: 'fail'; command: string });

let nextPid = 100;

export function createChildProcess(host: ChildProcessHost) {
  /** `stdin`: what a synchronous child reads from its stdin, which `node` without a script runs, as Node does. */
  function plan(file: string, args: string[], options: SpawnOptions, forkIpc: boolean, stdin?: string): Plan {
    const argv = [file, ...args];
    const execPath = host.execPath();
    const stdio = normalizeStdio(options.stdio, forkIpc, options.silent);
    const cwd = options.cwd ? host.resolvePath(options.cwd instanceof URL ? decodeURIComponent(options.cwd.pathname) : String(options.cwd)) : host.cwd();
    const env = Object.fromEntries(Object.entries(options.env ?? host.env()).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])) as Record<string, string>;
    const common = { argv, cwd, env, stdio };
    // A WebAssembly program (wasi-program.ts) runs its launcher as the child's Node program.
    const wasm = options.shell ? null : wasmProgram(argv[0] ?? '', cwd);
    if (!wasm && (options.shell || !isNode(argv[0] ?? '', options.execPath ?? execPath))) {
      // A shell command line (spawn(cmd, { shell: true }), exec) is the command as written; otherwise quote the arguments.
      return { ...common, kind: 'shell', script: options.shell ? argv.join(' ') : argv.map(shellQuote).join(' ') };
    }
    const cmd: NodeCommand = wasm ? { execArgv: [], evalCode: `(${wasiLauncher})(require)`, script: null, args: [wasm, ...args], version: false } : parseNodeArgs(argv.slice(1));
    if (cmd.version) {
      cmd.evalCode = 'console.log(process.version)';
      cmd.script = null;
      cmd.args = [];
    }
    // `node --run x [-- args]`: the package's script, which the shell runs as npm run does, without its
    // pre and post scripts, as node --run does. Not its stdin's program (a synchronous child has one).
    const run = cmd.evalCode === null ? runScriptName(cmd.execArgv) : null;
    if (run) return { ...common, kind: 'shell', script: ['npm', 'run', run, '--ignore-scripts', '--', ...(cmd.script !== null ? [cmd.script, ...cmd.args] : [])].map(shellQuote).join(' ') };
    // `node` or `node -` runs what its stdin reads (process.argv[1]: `-`, or none).
    let script: string | null | undefined;
    if ((!cmd.script || cmd.script === '-') && cmd.evalCode === null && stdin !== undefined) {
      script = cmd.script;
      cmd.evalCode = stdin;
      cmd.script = null;
    }
    if (!cmd.script && cmd.evalCode === null) return { ...common, kind: 'fail', command: `${argv[0]} (without a script: the REPL)` };

    const execArgv = [...(forkIpc ? (options.execArgv ?? []) : []), ...cmd.execArgv];
    const { conditions, preload } = nodeOptions(execArgv, env);
    let main: string;
    const pid = nextPid++;
    // A program given as text runs as Node's [eval] (or [stdin]) of its cwd; its text is kept out of the
    // project's files until the child is over (ChildProcess.finish, runSync).
    if (cmd.evalCode !== null) main = writeEvalScript(host, cmd.evalCode);
    else main = cmd.script!.startsWith('/') ? cmd.script! : `${cwd}/${cmd.script}`.replace(/\/\.\//g, '/');
    const init: ThreadInit = {
      id: pid,
      workerData: null,
      env,
      argv: cmd.args,
      main,
      // process.argv[1]: none for node -e (as in Node), `-` or none for a program from stdin.
      ...(cmd.evalCode !== null ? { evalAs: script === undefined ? '[eval]' : '[stdin]', script: script ?? null } : {}),
      process: { cwd, execArgv, conditions, preload: preload.map((p) => (p.startsWith('.') ? `${cwd}/${p}` : p)), ipc: stdio.includes('ipc'), ...(wasm && stdio[0] === 'pipe' && stdin === undefined ? { stdinPipe: true } : {}) },
    };
    return { ...common, kind: 'node', init };
  }

  /** The WebAssembly program a command names (a path, not a name to look up): its absolute path, or null. */
  function wasmProgram(command: string, cwd: string): string | null {
    if (!command.includes('/')) return null;
    const path = command.startsWith('/') ? command : `${cwd}/${command}`.replace(/\/\.\//g, '/');
    try {
      const vfs = host.vfs();
      if (vfs.kind(path) !== 'file') return null;
      return isWasm(vfs.read(path).subarray(0, 4)) ? path : null;
    } catch {
      return null;
    }
  }

  class ChildProcess extends EventEmitter {
    pid: number | undefined = undefined;
    stdin: Writable | null = null;
    stdout: Readable | null = null;
    stderr: Readable | null = null;
    stdio: (Readable | Writable | null)[] = [];
    exitCode: number | null = null;
    signalCode: string | null = null;
    killed = false;
    connected = false;
    spawnfile = '';
    spawnargs: string[] = [];
    private worker: globalThis.Worker | null = null;
    /** What its Node program started with (not for a shell command). */
    private init: ThreadInit | null = null;
    private shell: { kill(): void } | null = null;
    private done = false;
    /** A signal (not kill(0)'s probe) is ending it: its program's or script's own end is not its exit. */
    private signalled = false;
    /** The signals the child's program listens for (see reportSignalListeners in worker.ts). */
    private listening = new Set<string>();

    /** Starts `node …` as a nested runtime, or fails (asynchronously, as Node does) for any other program. */
    start(file: string, args: string[], options: SpawnOptions, forkIpc: boolean) {
      this.spawnfile = file;
      this.spawnargs = [file, ...args];
      const p = plan(file, args, options, forkIpc);
      if (p.kind === 'shell') return this.runShell(p.script, p.cwd, p.env, p.stdio, options);
      if (p.kind === 'fail') return this.fail(p.command);
      const { argv, stdio, init } = p;
      this.init = init;
      this.pid = init.id;
      const ipc = init.process!.ipc;

      // stdio: 'pipe' gives streams, 'inherit' writes to this process's output, 'ignore' drops it.
      const out = (fd: 1 | 2) => (stdio[fd] === 'pipe' ? new Readable({ read() {} }) : null);
      this.stdout = out(1);
      this.stderr = out(2);
      // A child whose stdin is the pipe (init.process.stdinPipe) gets what is written; another's is dropped.
      const toStdin = (data: Uint8Array | null) => this.worker?.postMessage({ type: 'stdin', data } satisfies ToWorker);
      // Its end once: when the pipe ends, or is destroyed without ending.
      let stdinEnded = false;
      const endStdin = () => {
        if (!stdinEnded) toStdin(null);
        stdinEnded = true;
      };
      this.stdin =
        stdio[0] !== 'pipe'
          ? null
          : init.process!.stdinPipe
            ? new Writable({
                write: (chunk: Uint8Array, _e, cb) => (toStdin(new Uint8Array(chunk)), cb()),
                final: (cb) => (endStdin(), cb()),
                destroy: (error, cb) => (endStdin(), cb(error)),
              })
            : new Writable({ write: (_c, _e, cb) => cb() });
      this.stdio = [this.stdin, this.stdout, this.stderr];
      for (const s of [this.stdout, this.stderr]) if (s && options.encoding && options.encoding !== 'buffer') s.setEncoding(options.encoding as BufferEncoding);
      let stderrTail = '';
      const write = (fd: 1 | 2, text: string) => {
        if (fd === 2 && options.sandburgCommand) stderrTail = (stderrTail + text).slice(-4000);
        if (stdio[fd] === 'inherit') host.write(fd === 1 ? 'stdout' : 'stderr', text);
        else if (stdio[fd] === 'pipe') (fd === 1 ? this.stdout : this.stderr)!.push(Buffer.from(text));
      };
      if (options.sandburgCommand) {
        this.once('exit', (code: number | null) => {
          if (code && !this.signalled) host.reportExit?.({ command: argv.join(' '), code, stderr: stderrTail });
        });
      }
      this.connected = ipc;
      if (options.signal?.aborted) {
        timers.setTimeout(() => this.finish(null, 'SIGTERM'), 0);
        return;
      }
      if (options.signal) {
        const onAbort = () => this.kill('SIGTERM');
        options.signal.addEventListener('abort', onAbort, { once: true });
        this.once('exit', () => options.signal!.removeEventListener('abort', onAbort));
      }

      try {
        this.worker = startRuntime(
          host,
          init,
          (m) => {
            if (m.type === 'log') write(m.stream === 'stdout' ? 1 : 2, m.text);
            else if (m.type === 'message') this.emit('message', m.data);
            else if (m.type === 'exit') this.finish(Number(m.code ?? 0), null);
            else if (m.type === 'signalled') this.finish(null, m.name);
            else if (m.type === 'signal-listeners') this.listening = new Set(m.names);
            else if (m.type === 'fatal') {
              write(2, `${m.stack ?? m.message}\n`);
              this.finish(1, null);
            }
          },
          (message) => {
            write(2, `${message}\n`);
            this.finish(1, null);
          },
        );
      } catch (e) {
        // The child never started: its program given as text goes too (finish() does not run).
        dropEvalScript(host, init);
        throw e;
      }
      timers.setTimeout(() => this.emit('spawn'), 0);
    }

    /** Runs a command line in the runtime's shell; each Node program it starts is a child runtime. */
    private runShell(script: string, cwd: string, env: Record<string, string>, stdio: Stdio[], options: SpawnOptions) {
      this.pid = nextPid++;
      const out = (fd: 1 | 2) => (stdio[fd] === 'pipe' ? new Readable({ read() {} }) : null);
      this.stdout = out(1);
      this.stderr = out(2);
      this.stdin = stdio[0] === 'pipe' ? new Writable({ write: (_c, _e, cb) => cb() }) : null;
      this.stdio = [this.stdin, this.stdout, this.stderr];
      for (const s of [this.stdout, this.stderr]) if (s && options.encoding && options.encoding !== 'buffer') s.setEncoding(options.encoding as BufferEncoding);
      const write = (fd: 1 | 2, text: string) => {
        if (stdio[fd] === 'inherit') host.write(fd === 1 ? 'stdout' : 'stderr', text);
        else if (stdio[fd] === 'pipe') (fd === 1 ? this.stdout : this.stderr)!.push(Buffer.from(text));
      };
      const vfs = host.vfs();
      if (options.signal?.aborted) {
        timers.setTimeout(() => this.finish(null, 'SIGTERM'), 0);
        return;
      }
      if (options.signal) {
        const onAbort = () => this.kill('SIGTERM');
        options.signal.addEventListener('abort', onAbort, { once: true });
        this.once('exit', () => options.signal!.removeEventListener('abort', onAbort));
      }
      if (options.sandburgDevScript) {
        devScriptRunning(1);
        this.once('exit', () => devScriptRunning(-1));
      }
      this.shell = runScript(script, cwd, env, {
        node: (argv, o) => {
          const child = new ChildProcess();
          child.start(argv[0], argv.slice(1), { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], sandburgCommand: true }, false);
          child.stdout?.on('data', (d: Buffer) => o.write(1, d.toString()));
          child.stderr?.on('data', (d: Buffer) => o.write(2, d.toString()));
          let ended = false;
          const end = (code: number | null) => {
            if (ended) return;
            ended = true;
            o.onExit(code ?? 1);
          };
          child.on('exit', (code: number | null) => end(code));
          child.on('error', () => end(127));
          return { kill: () => child.kill() };
        },
        readFile: (path) => {
          try {
            return new TextDecoder().decode(vfs.read(path));
          } catch {
            return null;
          }
        },
        exists: (path) => vfs.exists(path),
        write,
        // Once a signal is ending it, the script's end (its commands killed: 143, as kill() kills them)
        // is not its exit: kill() reports the signal. kill(0) only probes: the script's end is.
        onExit: (code) => {
          if (!this.signalled) this.finish(code, null);
        },
        stepsAhead: shellStepsAhead,
      });
      timers.setTimeout(() => this.emit('spawn'), 0);
    }

    private fail(command: string) {
      timers.setTimeout(() => {
        this.emit('error', Object.assign(notSupported(`spawning "${command}"`), { path: command, spawnargs: this.spawnargs.slice(1) }));
        this.exitCode = -38;
        this.emit('close', -38, null);
      }, 0);
    }

    private finish(code: number | null, signal: string | null) {
      if (this.done) return;
      this.done = true;
      this.worker?.terminate();
      if (this.init) dropEvalScript(host, this.init);
      this.exitCode = code;
      this.signalCode = signal;
      if (this.connected) {
        this.connected = false;
        this.emit('disconnect');
      }
      this.stdout?.push(null);
      this.stderr?.push(null);
      this.emit('exit', code, signal);
      timers.setTimeout(() => this.emit('close', code, signal), 0);
    }

    kill(signal: unknown = 'SIGTERM') {
      // Signal 0 (as in Node) only tells whether the child can be signalled: it goes on running.
      // What is neither a signal's name nor its number is ERR_UNKNOWN_SIGNAL, whatever its type.
      if (typeof signal !== 'string' && typeof signal !== 'number') throw Object.assign(new TypeError(`Unknown signal: ${inspect(signal)}`), { code: 'ERR_UNKNOWN_SIGNAL' });
      const name = signal === 0 ? null : signalName(signal, 'signal');
      if (this.done || (!this.worker && !this.shell)) return false;
      this.killed = true;
      if (name === null) return true;
      this.signalled = true;
      // A Node program gets the signal as Node delivers one: to its listeners (process.on('SIGTERM')),
      // and it ends as they decide (next dev persists Turbopack's cache first). With none, it ends at
      // once (a listener removed meanwhile: its runtime answers signalled, and it ends then).
      // SIGKILL and SIGSTOP cannot be listened to.
      if (this.worker && this.listening.has(name) && name !== 'SIGKILL' && name !== 'SIGSTOP') {
        this.worker.postMessage({ type: 'signal', name } satisfies ToWorker);
        return true;
      }
      this.shell?.kill();
      this.finish(null, name);
      return true;
    }
    send(message: unknown, ...rest: unknown[]) {
      const cb = rest.find((x) => typeof x === 'function') as ((e: Error | null) => void) | undefined;
      if (!this.connected || !this.worker) {
        const err = Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
        if (cb) timers.setTimeout(() => cb(err), 0);
        else timers.setTimeout(() => this.emit('error', err), 0);
        return false;
      }
      cloningEnv(message, (data) => this.worker!.postMessage({ type: 'message', data } satisfies ToWorker));
      if (cb) timers.setTimeout(() => cb(null), 0);
      return true;
    }
    disconnect() {
      if (!this.connected) return;
      this.connected = false;
      this.worker?.postMessage({ type: 'disconnect' } satisfies ToWorker);
      timers.setTimeout(() => this.emit('disconnect'), 0);
    }
    ref() {
      if (this.worker && !this.done) liveRuntimes.add(this.worker);
      return this;
    }
    unref() {
      if (this.worker) liveRuntimes.delete(this.worker);
      return this;
    }
    [Symbol.dispose]() {
      this.kill();
    }
  }

  const argsAndOptions = (a?: unknown, b?: unknown): [string[], SpawnOptions] => (Array.isArray(a) ? [a.map(String), (b ?? {})] : [[], (a ?? {})]);

  function spawn(file: string, a?: unknown, b?: unknown) {
    const [args, options] = argsAndOptions(a, b);
    const child = new ChildProcess();
    child.start(String(file), args, options, false);
    return child;
  }
  function fork(modulePath: string | URL, a?: unknown, b?: unknown) {
    const [args, options] = argsAndOptions(a, b);
    const path = modulePath instanceof URL ? decodeURIComponent(modulePath.pathname) : String(modulePath);
    const child = new ChildProcess();
    child.start(options.execPath ?? host.execPath(), [...(options.execArgv ?? []), path, ...args], { ...options, execArgv: [] }, true);
    return child;
  }
  /** Runs a command to completion, collecting its output (exec, execFile). */
  function collect(child: ChildProcess, options: SpawnOptions, cb?: (e: Error | null, out: string | Buffer, err: string | Buffer) => void) {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // The streams have the encoding asked for (setEncoding): a string is in it, not in UTF-8.
    const bytes = (d: Buffer | string) => (typeof d === 'string' ? Buffer.from(d, (options.encoding as BufferEncoding) ?? 'utf8') : d);
    child.stdout?.on('data', (d: Buffer | string) => out.push(bytes(d)));
    child.stderr?.on('data', (d: Buffer | string) => err.push(bytes(d)));
    const text = (b: Buffer[]) => (options.encoding === 'buffer' ? Buffer.concat(b) : Buffer.concat(b).toString((options.encoding as BufferEncoding) ?? 'utf8'));
    let failed = false;
    child.on('error', (e) => {
      failed = true;
      cb?.(e, text(out), text(err));
    });
    child.on('close', (code: number | null, signal: string | null) => {
      if (failed) return;
      const e = code === 0 ? null : Object.assign(new Error(`Command failed: ${child.spawnargs.join(' ')}\n${text(err)}`), { code, signal, killed: child.killed, cmd: child.spawnargs.join(' ') });
      cb?.(e, text(out), text(err));
    });
    return child;
  }
  function exec(command: string, a?: unknown, b?: unknown) {
    const options = (typeof a === 'object' && a) || {};
    const cb = [a, b].find((x) => typeof x === 'function') as Parameters<typeof collect>[2];
    const child = new ChildProcess();
    child.start(command, [], { ...options, shell: true, stdio: 'pipe' }, false);
    return collect(child, options, cb);
  }
  function execFile(file: string, a?: unknown, b?: unknown, c?: unknown) {
    const args = Array.isArray(a) ? a.map(String) : [];
    const options = ([a, b].find((x) => x && typeof x === 'object' && !Array.isArray(x)) ?? {}) as SpawnOptions;
    const cb = [a, b, c].find((x) => typeof x === 'function') as Parameters<typeof collect>[2];
    const child = new ChildProcess();
    child.start(file, args, { ...options, stdio: 'pipe' }, false);
    return collect(child, options, cb);
  }
  // util.promisify(exec) and (execFile), as Node's: { stdout, stderr }, or the error with both.
  for (const run of [exec, execFile] as ((...args: unknown[]) => ChildProcess)[]) {
    const promise = (...args: unknown[]) => {
      let child: ChildProcess | undefined;
      const result = new Promise((resolve, reject) => {
        child = run(...args, (e: Error | null, stdout: unknown, stderr: unknown) => (e ? reject(Object.assign(e, { stdout, stderr })) : resolve({ stdout, stderr })));
      });
      return Object.assign(result, { child });
    };
    Object.defineProperty(run, Symbol.for('nodejs.util.promisify.custom'), { value: promise });
  }
  const ERRNO: Record<string, number> = { ETIMEDOUT: -110, ENOBUFS: -105 };
  const spawnError = (code: string, file: string, spawnargs: string[]) =>
    Object.assign(new Error(`spawnSync ${file} ${code}`), { errno: ERRNO[code], code, syscall: `spawnSync ${file}`, path: file, spawnargs });

  /**
   * spawnSync: runs the command while this thread blocks (see sync-child.ts), with Node's result.
   * `api` names the call in the error for a command that cannot start (no helper to start it).
   */
  function runSync(api: string, file: string, args: string[], options: SyncOptions): SyncResult {
    // Before anything runs, as Node checks it.
    const killSignal = signalName(options.killSignal);
    const input = options.input === undefined ? undefined : typeof options.input === 'string' ? Buffer.from(options.input, (options.encoding && options.encoding !== 'buffer' ? options.encoding : 'utf8') as BufferEncoding) : new Uint8Array(options.input.buffer, options.input.byteOffset, options.input.byteLength).slice();
    const stdinText = input ? new TextDecoder().decode(input) : '';
    const p = plan(file, args, options, false, stdinText);
    const { stdio } = p;
    // As Node reports it: a shell command is /bin/sh -c <script>.
    const [errFile, errArgs] = p.kind === 'shell' && options.shell ? [typeof options.shell === 'string' ? options.shell : '/bin/sh', ['-c', p.script]] : [file, args];
    const deadline = options.timeout && options.timeout > 0 ? performance.now() + options.timeout : Infinity;
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    const chunks: Buffer[][] = [[], [], []];
    const sizes = [0, 0, 0];
    let wrote = false;
    /** Why the command ended early: its time or its output ran out, its runtime failed or could not start. */
    let stopped: { timedOut: true } | { overflow: true } | { error: Error } | null = null;
    const write = (fd: 1 | 2, text: string): boolean => {
      if (stopped) return false;
      wrote = true;
      if (stdio[fd] === 'inherit') host.write(fd === 1 ? 'stdout' : 'stderr', text);
      else if (stdio[fd] === 'pipe') {
        const bytes = Buffer.from(text);
        chunks[fd].push(bytes);
        sizes[fd] += bytes.length;
        if (sizes[fd] > maxBuffer) return false;
      }
      return true;
    };
    /** Runs a Node program to its end: its exit code, or null once stopped. Its program given as text goes with it. */
    const runNode = (init: ThreadInit): number | null => {
      try {
        return runNodeProgram(init);
      } finally {
        dropEvalScript(host, init);
      }
    };
    const runNodeProgram = (init: ThreadInit): number | null => {
      if (stopped) return null;
      if (performance.now() >= deadline) {
        stopped = { timedOut: true };
        return null;
      }
      const sync = syncChannel();
      const child = host.spawnSync?.({ ...init, process: { ...init.process!, sync, stdin: input } }, sync) ?? null;
      if (!child) {
        const command = [file, ...args].join(' ');
        stopped = {
          error: Object.assign(new Error(`child_process.${api}("${command}") cannot run yet: the runtime's helper worker, which starts a synchronous child process, has not started. Call it once the program has run a task (after an await or a timer), or use the asynchronous API.`), {
            code: 'ENOSYS',
            errno: -38,
            syscall: `spawnSync ${errFile}`,
            path: errFile,
            spawnargs: errArgs,
          }),
        };
        return null;
      }
      let end: SyncEnd;
      try {
        end = serveSyncChild(sync, host.vfs(), deadline, write);
      } finally {
        child.kill();
      }
      if ('code' in end) return end.code;
      if ('crashed' in end) {
        write(2, 'the child process\'s runtime failed to start, crashed, or was refused by the runtime\'s helper\n');
        return 1;
      }
      stopped = end;
      return null;
    };

    let status: number | null = null;
    let pid = nextPid;
    if (p.kind === 'fail') stopped = { error: Object.assign(notSupported(`spawning "${p.command}"`), { path: p.command, spawnargs: args }) };
    else if (p.kind === 'node') {
      pid = p.init.id;
      status = runNode(p.init);
    } else {
      pid = nextPid++;
      runShell(p.script, p.cwd, p.env, (code) => {
        status = code;
      });
    }
    /** Runs a command line to its end in the shell, this thread blocked; its Node programs too (node --run's script in the shell again). */
    function runShell(script: string, cwd: string, env: Record<string, string>, onExit: (code: number) => void) {
      runScript(script, cwd, env, {
        node: (argv, o) => {
          const sub = plan(argv[0], argv.slice(1), { cwd: o.cwd, env: o.env }, false, stdinText);
          if (sub.kind === 'shell') runShell(sub.script, sub.cwd, sub.env, o.onExit);
          else o.onExit(sub.kind === 'node' ? (runNode(sub.init) ?? 143) : 127);
          return { kill: () => {} };
        },
        readFile: (path) => {
          try {
            return new TextDecoder().decode(host.vfs().read(path));
          } catch {
            return null;
          }
        },
        exists: (path) => host.vfs().exists(path),
        write: (fd, text) => {
          if (!write(fd, text) && !stopped) stopped = { overflow: true };
        },
        onExit,
        sync: {
          sleep: (ms) => {
            if (stopped) return;
            const left = deadline - performance.now();
            const wait = Math.min(Number.isNaN(ms) ? 0 : ms, left);
            if (wait === Infinity) {
              // sleep inf without a timeout: as it would natively, until killed (nothing kills this thread's wait).
              stopped = { error: Object.assign(new Error(`child_process.${api}: "sleep" without end and without a timeout would block this thread forever`), { code: 'EINVAL' }) };
              return;
            }
            if (ms >= left) stopped = { timedOut: true };
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, wait));
          },
        },
      });
    }
    const encoding = options.encoding && options.encoding !== 'buffer' ? (options.encoding as BufferEncoding) : null;
    const output = (fd: 1 | 2) => {
      if (stdio[fd] !== 'pipe') return null;
      const bytes = Buffer.concat(chunks[fd]);
      return encoding ? bytes.toString(encoding) : bytes;
    };
    const stdout = output(1);
    const stderr = output(2);
    if (stopped && 'error' in stopped) {
      // As Node's result for a command that did not start; with what a script wrote before one of its commands could not.
      if (!wrote) return { error: stopped.error, status: null, signal: null, output: null, pid: 0, stdout: undefined, stderr: undefined };
      return { error: stopped.error, status: null, signal: null, output: [null, stdout, stderr], pid: 0, stdout, stderr };
    }
    const signal = stopped ? killSignal : null;
    const result: SyncResult = { status: stopped ? null : status, signal, output: [null, stdout, stderr], pid, stdout, stderr };
    return stopped ? { error: spawnError('timedOut' in stopped ? 'ETIMEDOUT' : 'ENOBUFS', errFile, errArgs), ...result } : result;
  }

  /** execSync's and execFileSync's end: stderr shown unless stdio was given, an error for a failure (Node's checkExecSyncError). */
  function execResult(ret: SyncResult, options: SyncOptions, command: string): string | Buffer | null | undefined {
    if (!options.stdio && ret.stderr) host.write('stderr', ret.stderr.toString());
    if (ret.error) throw Object.assign(ret.error, ret);
    if (ret.status !== 0) {
      const stderr = ret.stderr?.length ? `\n${ret.stderr.toString()}` : '';
      throw Object.assign(new Error(`Command failed: ${command}${stderr}`), ret);
    }
    return ret.stdout;
  }

  function spawnSync(file: string, a?: unknown, b?: unknown): SyncResult {
    const [args, options] = argsAndOptions(a, b) as [string[], SyncOptions];
    return runSync('spawnSync', String(file), args, options);
  }
  function execSync(command: string, options: SyncOptions = {}) {
    return execResult(runSync('execSync', String(command), [], { ...options, shell: options.shell || true }), options, command);
  }
  function execFileSync(file: string, a?: unknown, b?: unknown) {
    const [args, options] = argsAndOptions(a, b) as [string[], SyncOptions];
    return execResult(runSync('execFileSync', String(file), args, options), options, [options.argv0 ?? file, ...args].join(' '));
  }

  return {
    ChildProcess,
    spawn,
    fork,
    exec,
    execFile,
    spawnSync,
    execSync,
    execFileSync,
  };
}

/** A kill signal's name, as the child's result reports it (SIGTERM by default; SIGIOT is SIGABRT): Node's ERR_UNKNOWN_SIGNAL for one it does not know (SIGBREAK, on Linux). */
function signalName(signal: unknown, what = 'options.killSignal'): string {
  if (signal == null) return 'SIGTERM';
  if (typeof signal !== 'string' && typeof signal !== 'number') {
    const received = typeof signal === 'object' ? `an instance of ${signal?.constructor?.name ?? 'Object'}` : `type ${typeof signal} (${String(signal)})`;
    throw Object.assign(new TypeError(`The "${what}" ${what.includes('.') ? 'property' : 'argument'} must be one of type string or number. Received ${received}`), { code: 'ERR_INVALID_ARG_TYPE' });
  }
  const number = typeof signal === 'number' ? signal : SIGNALS[String(signal).toUpperCase()];
  const name = Object.keys(SIGNALS).find((n) => SIGNALS[n] === number);
  if (!name) throw Object.assign(new TypeError(`Unknown signal: ${signal}`), { code: 'ERR_UNKNOWN_SIGNAL' });
  return name;
}

function shellQuote(word: string): string {
  return /^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

function normalizeStdio(stdio: Stdio | Stdio[] | undefined, forkIpc: boolean, silent?: boolean): Stdio[] {
  let list: Stdio[];
  if (Array.isArray(stdio)) list = [...stdio];
  else if (stdio === undefined) list = forkIpc ? (silent ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'inherit', 'inherit']) : ['pipe', 'pipe', 'pipe'];
  else list = [stdio, stdio, stdio];
  for (let i = 0; i < 3; i++) {
    const v = list[i];
    // A file descriptor or stream of this process (process.stdout): the child writes to this process's output.
    list[i] = v === null || v === undefined || v === 'overlapped' ? 'pipe' : typeof v === 'number' ? (v <= 2 ? 'inherit' : 'ignore') : typeof v === 'object' ? 'inherit' : v;
  }
  if (forkIpc && !list.includes('ipc')) list.push('ipc');
  return list;
}
