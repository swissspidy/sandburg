/**
 * A Node.js process in the browser: Sandburg's runtime (ADR 0006) in a Web
 * Worker, as the host page sees it. Used by the node adapter (the app is the
 * process) and by the esbuild adapter (the app's backend is the process).
 */
import { AdapterError, type Activity } from '../../host/types.ts';
import type { FileTree } from '../../types.ts';
import type { FromWorker, ToWorker } from '../../node-runtime/messages.ts';
import type { CacheEntry } from '../../node-runtime/cache-tree.ts';
import type { BridgeReply, BridgedRequest } from '../sw-bridge.ts';
import { traceTransfer } from '../../transfer-trace.ts';

/** Whether the host traces transfers (src/transfer-trace.ts): the host page says so. */
const tracing = () => !!(globalThis as { __sandburgTraceTransfers?: boolean }).__sandburgTraceTransfers;

export interface NodeProcessOptions {
  files: FileTree;
  env: Record<string, string>;
  installKey: string | null;
  /** The URL of a preload bundle for the install (see adapters/node/index.ts). */
  preload?: string | null;
  /** The URL of a bundle of project files to start with. */
  filesBundle?: string | null;
  /**
   * Installed files the preload bundle only names (over its bound: WebAssembly binaries), which the
   * page downloads as it starts the runtime, and compiles if they are WebAssembly (see sideFileUrl).
   */
  sideFiles?: string[];
  /** What the host compiled for earlier runs of the project (see compile-cache.ts). */
  compileCache?: { key: string; bundle: string | null } | null;
  /** Project directories whose CommonJS files the runtime has compiled as they are written (node-runtime/compile-ahead.ts). */
  compileAhead?: string[];
  nodeModules: Record<string, number> | null;
  /** node_modules installed in the browser: one block of shared memory and its index (see npm/install.ts). */
  pack?: { sab: SharedArrayBuffer; index: Record<string, [number, number]> } | null;
  /** A port to the page's compiler (compile-worker.ts), when the packages were installed in the browser. */
  compilePort?: MessagePort | null;
  log(stream: 'stdout' | 'stderr', line: string): void;
  /** What the program is, for messages ("the app", "the backend"). */
  label?: string;
  /** A runtime worker started earlier, waiting for its init message (see prepare() in browser.ts). */
  worker?: Worker;
  /** Started by a TypeScript runner (tsx, ts-node): `./x.js` imports resolve to `./x.ts`. */
  tsRunner?: boolean;
  /** Node options of the program (`node --conditions=development …`). */
  execArgv?: string[];
}

/** A file of a dev server's cache: text, or binary as base64. */
export type CacheFile = string | { base64: string };

/** A dev server's cache as the runtime read it (readCache): its files [path, size], and their bytes as a bundle if asked. */
export interface CacheSnapshot {
  files: CacheEntry[];
  bundle: ArrayBuffer | null;
}

/**
 * Where the runtime reaches the host (worker script, installed files, compiles). /__sandburg on a
 * sandbox origin; a page may set another (the static demos serve it under their own path).
 */
export function hostBase(): string {
  return globalThis.__sandburgBase ?? '/__sandburg';
}

/** The largest bundle downloaded ahead (prefetchBundle); a larger one fails there and the runtime asks for it. */
const PREFETCH_MAX = 1 << 30;

/**
 * Starts downloading a bundle the runtime reads as it starts (the install's preload bundle, a dev
 * server's cache), while the worker loads: into shared memory, which the runtime waits on instead of
 * requesting the bundle itself (worker.ts, prefetchedBody). Its state (0 downloading, 1 done, 2
 * failed) and length, then the bytes; the memory grows to the bundle's size (its maximum reserves
 * address space only). Null where there is no shared memory.
 */
function prefetchBundle(url: string | null | undefined, signal: AbortSignal, done?: (bytes: Uint8Array | null) => void): SharedArrayBuffer | null {
  if (!url || !globalThis.crossOriginIsolated || signal.aborted) return null;
  let sab: SharedArrayBuffer;
  try {
    sab = new SharedArrayBuffer(8, { maxByteLength: 8 + PREFETCH_MAX });
  } catch {
    return null;
  }
  const state = new Int32Array(sab, 0, 2);
  let settled = false;
  const settle = (status: number, length = 0) => {
    if (settled) return;
    settled = true;
    Atomics.store(state, 1, length);
    Atomics.store(state, 0, status);
    Atomics.notify(state, 0);
    // The bytes once downloaded, null if the download failed.
    if (status !== 1) done?.(null);
  };
  const t0 = performance.now();
  void (async () => {
    const res = await fetch(url, { signal });
    if (!res.ok || !res.body) return settle(2);
    const declared = Number(res.headers.get('content-length'));
    if (declared > PREFETCH_MAX) {
      await res.body.cancel().catch(() => {});
      return settle(2);
    }
    let length = 0;
    if (declared > 0) sab.grow(8 + declared);
    // Written as it arrives: no copy of the whole body first.
    const reader = res.body.getReader();
    for (;;) {
      const { done: finished, value } = await reader.read();
      if (finished) break;
      if (signal.aborted || length + value.length > PREFETCH_MAX) {
        await reader.cancel().catch(() => {});
        return settle(2);
      }
      if (8 + length + value.length > sab.byteLength) sab.grow(Math.min(8 + PREFETCH_MAX, Math.max(8 + length + value.length, sab.byteLength * 2)));
      new Uint8Array(sab, 8 + length, value.length).set(value);
      length += value.length;
    }
    settle(1, length);
    traceTransfer({ hop: 'host→page prefetch', what: url, bytes: length, encoding: 'shared', ms: performance.now() - t0 });
    done?.(new Uint8Array(sab, 8, length));
  })().catch(() => settle(2));
  return sab;
}

/** Where an installed file is downloaded on the side (by the page, or the runtime's helper: downloadOnSide in host-files.ts). */
function sideFileUrl(base: string, installKey: string, rel: string): string {
  return `${base}/nm/${installKey}/f/${rel}?side=1`;
}

/** How long a server on a port the system picked waits before it may be taken for the app (see 'listening'). */
const EPHEMERAL_PATIENCE_MS = 5_000;

/** How long every process of the program serves a port, with no new port, before pagePort takes a port that sent no HTML. */
const SETTLED_MS = 1000;

/** What a WebSocket-only server (ws) answers a plain GET with: not the app's server, whatever listened first. */
const UPGRADE_REQUIRED = 426;

/** How long serverPort waits for a server's answer before taking it for the app's (a server may answer GET / only later, or never). */
const SERVER_PROBE_MS = 2000;

/**
 * What the head of an answer to pagePort's probe (GET /) tells: whether it is the page (null: the
 * body tells, see sniffHtml and sniffMarkup), and whether it said it serves something else (notPage:
 * a status of 400 or more, or a Content-Type other than HTML or plain text, as an API's JSON).
 */
export function probeAnswer(status: number, contentType: string | undefined): { page: boolean | null; notPage: boolean } {
  // A WebSocket-only server (Vite's HMR server in middleware mode, on 24678): neither the page nor an API.
  if (status === UPGRADE_REQUIRED) return { page: false, notPage: false };
  if (status >= 400) return { page: false, notPage: true };
  if (contentType === undefined) return { page: null, notPage: false };
  const html = /html/i.test(contentType);
  // HTML by its Content-Type, but Express's res.send('API server running') says text/html of any
  // string (#199): a 2xx answer is the page only if its body has markup. A redirect is taken as it says.
  if (html && status < 300) return { page: null, notPage: false };
  return { page: html, notPage: !html && !/^\s*text\/plain/i.test(contentType) };
}

/**
 * Whether pagePort, with every port probed and none the page's, takes the first port now: after
 * `patience` ms without a new port, or SETTLED_MS after the last port or report once no process of
 * the program is still starting (process-tree.ts in the runtime), unless a port said it serves
 * something else (a Content-Type other than HTML or plain text, or a status of 400 or more: an
 * API). A process may serve an API first and its page's dev server seconds later (Vite's
 * createServer); then only a new port, or the patience, ends the wait.
 */
export function pagePortSettled(s: { now: number; lastPort: number; patience: number; starting: number | null; startingSince: number; notPage: boolean }): boolean {
  if (s.now - s.lastPort > s.patience) return true;
  return s.starting === 0 && !s.notPage && s.now - Math.max(s.lastPort, s.startingSince) > SETTLED_MS;
}

/** How much of a body without a Content-Type is read to tell whether it is HTML. */
const SNIFF_BYTES = 512;
const DOCUMENT_STARTS = ['<!doctype html', '<html', '<head', '<body', '<!--'];

/**
 * Whether a body without a Content-Type is HTML (as a browser sniffs it): its first tag is one of a
 * document's, or a comment. null while the bytes so far are only the start of one (a streamed
 * body's first chunk can end inside its first tag).
 */
export function sniffHtml(bytes: Uint8Array): boolean | null {
  const head = new TextDecoder().decode(bytes.subarray(0, SNIFF_BYTES)).replace(/^\uFEFF/, '').trimStart().toLowerCase();
  if (/^<(?:(?:!doctype html|html|head|body)[\s>]|!--)/.test(head)) return true;
  if (bytes.length >= SNIFF_BYTES) return false;
  return DOCUMENT_STARTS.some((start) => start.startsWith(head)) ? null : false;
}

/** Whether a whole body without a Content-Type is HTML (see sniffHtml). */
export function looksLikeHtml(bytes: Uint8Array): boolean {
  return sniffHtml(bytes) === true;
}

/**
 * Whether a body sent as text/html has markup: a whole tag, a doctype or a comment in its first bytes
 * (a page may start with a fragment, as `<h1>`), not only text, as a server's plain-text status line
 * sent as text/html (Express's res.send of a string). null while the bytes so far have none.
 */
export function sniffMarkup(bytes: Uint8Array): boolean | null {
  const head = new TextDecoder().decode(bytes.subarray(0, SNIFF_BYTES));
  // A whole start or end tag, a doctype or a comment: not a lone `<` in text (`a<b`). A quoted
  // attribute value may hold `<` or `>` (`<input value="<">`).
  if (/<!--|<!doctype\s|<\/?[a-z][a-z0-9-]*(?:\s(?:[^<>"']|"[^"]*"|'[^']*')*)?\/?>/i.test(head)) return true;
  return bytes.length >= SNIFF_BYTES ? false : null;
}

export class NodeProcess {
  /** Ports the program's HTTP servers listen on, in the order they started. */
  readonly ports: number[] = [];
  /** How many of the program's processes are still starting (process-tree.ts in the runtime); null until it reports. */
  private starting: number | null = null;
  private startingSince = 0;
  /** Commands of the dev script that exited with an error (a backend that crashed, say). */
  readonly failedCommands: { command: string; code: number; stderr: string }[] = [];
  failure: Error | null = null;
  exitCode: number | null = null;
  /** Called with true once the program exits, false when it has no listener for stop()'s signal. */
  private exitWaiters: ((exited: boolean) => void)[] = [];
  private worker: Worker;
  private terminated = false;
  private abort = new AbortController();
  private sideCompiledPort: MessagePort | null = null;
  private crashes = new BroadcastChannel('sandburg-wasm-thread-crash');
  private ready = false;
  private waiters = new Set<() => void>();
  private pending = new Map<number, BridgeReply>();
  /** When each pending request was sent (see activity()). */
  private sent = new Map<number, number>();
  /**
   * The port each pending request went to, and whether the page asked for the server by its localhost
   * URL (/__sandburg_backend/<port>/…): for its redirects (unlocalize) and its CORS headers (crossPort).
   */
  private answering = new Map<number, { port: number; byLocalUrl: boolean }>();
  /** Pending requests the program sent itself (its fetch()): no page cookies go with them or come of them. */
  private fromProgram = new Set<number>();
  private lastRequest = performance.now();
  private sockets = new Map<number, MessagePort>();
  private nextId = 1;
  private label: string;
  private partial = { stdout: '', stderr: '' };
  private trees = new Map<number, { resolve: (files: Record<string, CacheFile>) => void; reject: (err: Error) => void }>();
  private projectReadsAnswers = new Map<number, (answer: { reads: string[] | null; installed: boolean[] } | null) => void>();
  private caches = new Map<number, (cache: CacheSnapshot | null) => void>();
  /** When the page last sent the runtime a request or heard from it (see activity()). */
  private lastActivity = performance.now();

  constructor(opts: NodeProcessOptions) {
    this.label = opts.label ?? 'the app';
    const base = hostBase();
    this.worker = opts.worker ?? new Worker(`${base}/node-worker.js`);
    const prefetched: Record<string, SharedArrayBuffer> = {};
    for (const url of [opts.preload, opts.filesBundle]) {
      const sab = prefetchBundle(url, this.abort.signal);
      if (url && sab) prefetched[url] = sab;
    }
    // The bundle's large files, from the start (the runtime would ask for them only once it has read
    // the bundle, ~0.4 s later): Turbopack's 146 MB WebAssembly binary, which the page also compiles
    // off its thread, for the program's synchronous compile to take (compiledOnSide in host-files.ts).
    const sideCompiled = opts.installKey && opts.sideFiles?.length ? new MessageChannel() : null;
    this.sideCompiledPort = sideCompiled?.port1 ?? null;
    const postCompiled = (rel: string, module: WebAssembly.Module | null) => {
      if (!this.terminated) this.sideCompiledPort?.postMessage({ rel, module });
    };
    for (const rel of opts.installKey ? (opts.sideFiles ?? []) : []) {
      const url = sideFileUrl(base, opts.installKey!, rel);
      const sab = prefetchBundle(url, this.abort.signal, (bytes) => {
        if (!rel.endsWith('.wasm') || this.terminated) return;
        // Answered whatever becomes of it: Next.js waits for the module before it loads its bindings.
        if (!bytes) return postCompiled(rel, null);
        // A copy: WebAssembly does not compile from shared memory.
        void WebAssembly.compile(bytes.slice()).then(
          (module) => postCompiled(rel, module),
          () => postCompiled(rel, null),
        );
      });
      if (sab) prefetched[url] = sab;
    }
    this.worker.onmessage = (e: MessageEvent<FromWorker>) => this.onMessage(e.data, opts);
    this.worker.onerror = (e) => this.fail(new AdapterError('INTERNAL', `runtime worker error: ${e.message}`));
    // A WebAssembly thread of the app's process that crashed while its parent was blocked (it
    // reports here directly; WASM_CRASH_CHANNEL in threads.ts).
    this.crashes.onmessage = (e: MessageEvent<{ message: string; stack?: string }>) =>
      this.fail(new AdapterError('INTERNAL', [e.data.message, ...(e.data.stack ?? '').split('\n').slice(1)].join('\n').trim()));
    this.send(
      { type: 'init', cwd: '/app', env: opts.env, files: opts.files, installKey: opts.installKey, preload: opts.preload ?? null, filesBundle: opts.filesBundle ?? null, prefetched, ...(sideCompiled ? { sideCompiled: sideCompiled.port2 } : {}), compileCache: opts.compileCache ?? null, ...(opts.compileAhead?.length ? { compileAhead: opts.compileAhead } : {}), nodeModules: opts.nodeModules, pack: opts.pack ?? null, compilePort: opts.compilePort ?? null, base, tsRunner: opts.tsRunner, execArgv: opts.execArgv, ...(tracing() ? { trace: true } : {}) },
      [...(opts.compilePort ? [opts.compilePort] : []), ...(sideCompiled ? [sideCompiled.port2] : [])],
    );
  }

  /** To the runtime: only a message it takes compiles. */
  private send(msg: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
  }

  /** Resolves when the runtime has loaded. */
  started(): Promise<void> {
    return this.until(() => this.ready);
  }

  /** `track`: project directories whose changes the runtime notes from now on (see readCache's ifChanged). */
  run(main: string, argv: string[] = [], track?: string[]): void {
    this.send({ type: 'run', main, argv, track });
  }

  /** Resolves with the first listening port (or `port`, once it listens). Rejects if the program crashes or exits first. */
  async listening(port?: number): Promise<number> {
    await this.until(() => (port === undefined ? this.ports.length > 0 : this.ports.includes(port)));
    return port ?? this.ports[0];
  }

  /**
   * The port of the program's server: the first to listen, but for a WebSocket-only server's (it answers
   * GET / with 426 Upgrade Required). An Express app that embeds Vite in middleware mode listens after
   * Vite's HMR server has, on 24678 (#181). While another of the program's processes is still starting,
   * the page's server may be still to come: a dev.mjs that starts an API and then ng serve, which
   * listens once it has compiled (#193). Then the page's port is the app's (pagePort).
   */
  async serverPort(): Promise<number> {
    const skipped = new Set<number>();
    for (;;) {
      await this.until(() => this.ports.some((port) => !skipped.has(port)));
      const port = this.ports.find((p) => !skipped.has(p))!;
      if ((await this.probeStatus(port)) === UPGRADE_REQUIRED) {
        skipped.add(port);
        continue;
      }
      // Another server that listened meanwhile (the page's, as the launcher's count fell to 0) is weighed too.
      const starting = await this.othersStarting();
      return starting || this.ports.some((p) => p !== port && !skipped.has(p)) ? this.pagePort() : port;
    }
  }

  /**
   * Whether a process of the program is still starting once its first server listens (process-tree.ts in
   * the runtime). Its report may come just after the port's: it is waited for, SETTLED_MS at most. A
   * program that serves its port and starts nothing else counts 0; a launcher that serves none, or a
   * child that is still compiling, counts on. A runtime that does not report counts as none.
   */
  private async othersStarting(): Promise<boolean> {
    const deadline = Date.now() + SETTLED_MS;
    while (this.starting && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
    return !!this.starting;
  }

  /** The status a server answers GET / with: null when it fails, or has not answered within SERVER_PROBE_MS. */
  private probeStatus(port: number): Promise<number | null> {
    return new Promise((resolve) => {
      const channel = new MessageChannel();
      const done = (status: number | null) => {
        clearTimeout(timer);
        channel.port1.close();
        resolve(status);
      };
      const timer = setTimeout(() => done(null), SERVER_PROBE_MS);
      channel.port1.onmessage = (e) => {
        const m = e.data as { type: string; status?: number };
        if (m.type === 'start' || m.type === 'full') done(m.status ?? null);
        else if (m.type === 'error') done(null);
      };
      this.request(port, { method: 'GET', url: '/', headers: [['accept', 'text/html']], body: null }, channel.port2);
    });
  }

  /**
   * The port whose server serves the app's page: of the ports the program listens on, the first to
   * answer GET / with HTML (a dev script may start an API server before or beside the page's). If
   * none has, the first port: once no other server is coming (see pagePortSettled); else after
   * `patience` ms without a new port. The wait is long because some dev servers listen only once
   * they have compiled the app (ng serve, 20-40 s here), and an API server that started first must
   * not be taken for the app.
   */
  async pagePort(patience = 60_000): Promise<number> {
    await this.listening();
    const probed = new Set<number>();
    let found: number | null = null;
    let settled = 0;
    let lastPort = Date.now();
    /** Whether a port said it serves something else (see pagePortSettled). */
    let notPage = false;
    /** Ports of WebSocket-only servers (see UPGRADE_REQUIRED): never the app's, nor taken for it. */
    const webSocketOnly = new Set<number>();
    const probe = (port: number) => {
      probed.add(port);
      lastPort = Date.now();
      const channel = new MessageChannel();
      let decided = false;
      let sniffTimer: ReturnType<typeof setTimeout> | undefined;
      const done = (page: boolean) => {
        if (decided) return;
        decided = true;
        clearTimeout(sniffTimer);
        if (page && found === null) found = port;
        settled++;
        channel.port1.close();
        // The rest of an answer decided before its end is not read: it may still end by itself (a page's
        // render), but one still open SERVER_PROBE_MS later is cancelled, as a client that went away. Its
        // server learns it, and the request no longer counts as in flight (activity()).
        setTimeout(() => this.cancel(id), SERVER_PROBE_MS);
        for (const w of this.waiters) w();
      };
      // An answer without a Content-Type (a hand-written http server) is a page if its body starts as HTML does;
      // one sent as text/html, if its body has markup (see probeAnswer). Its first bytes are kept until they
      // tell (a chunk can end inside the first tag), or it ends, or SERVER_PROBE_MS pass: a body that stays
      // open with a few bytes that tell nothing is not the page, and must not keep pagePort from settling.
      let sniffed: Uint8Array | null = null;
      let sniff: (bytes: Uint8Array) => boolean | null = sniffHtml;
      channel.port1.onmessage = (e) => {
        const m = e.data as { type: string; status?: number; headers?: [string, string][]; body?: ArrayBuffer; chunk?: Uint8Array };
        if (sniffed) {
          if (m.type !== 'chunk') return done(m.type === 'end' && sniff(sniffed) === true);
          const joined = new Uint8Array(Math.min(sniffed.length + m.chunk!.length, SNIFF_BYTES));
          joined.set(sniffed);
          joined.set(m.chunk!.subarray(0, joined.length - sniffed.length), sniffed.length);
          sniffed = joined;
          const page = sniff(sniffed);
          return page === null ? undefined : done(page);
        }
        if (m.type === 'start' || m.type === 'full' || m.type === 'error') {
          const type = m.headers?.find(([k]) => k.toLowerCase() === 'content-type')?.[1];
          if (m.type === 'error') return done(false);
          if (m.status === UPGRADE_REQUIRED) webSocketOnly.add(port);
          const answer = probeAnswer(m.status!, type);
          if (answer.notPage) notPage = true;
          if (answer.page !== null) return done(answer.page);
          if (type !== undefined) sniff = sniffMarkup;
          if (m.type === 'full') return done(!!m.body && sniff(new Uint8Array(m.body)) === true);
          sniffed = new Uint8Array(0);
          sniffTimer = setTimeout(() => {
            done(false);
            this.cancel(id);
          }, SERVER_PROBE_MS);
        }
      };
      const id = this.request(port, { method: 'GET', url: '/', headers: [['accept', 'text/html']], body: null }, channel.port2);
    };
    const tick = setInterval(() => {
      for (const w of this.waiters) w();
    }, 250);
    try {
      await this.until(() => {
        for (const port of this.ports) if (!probed.has(port)) probe(port);
        if (found !== null || settled !== probed.size) return found !== null;
        // Only WebSocket-only servers so far: the app's server is still to come.
        const onlyWebSockets = this.ports.every((port) => webSocketOnly.has(port));
        return pagePortSettled({ now: Date.now(), lastPort, patience, starting: this.starting, startingSince: this.startingSince, notPage: notPage || onlyWebSockets });
      });
    } finally {
      clearInterval(tick);
    }
    return found ?? this.ports.find((port) => !webSocketOnly.has(port)) ?? this.ports[0];
  }

  /** The port of the app's page (its dev server), once known: the origin its requests come from (localOrigin). */
  appPort: number | null = null;

  /**
   * The page's origin as a browser on the developer's machine would send it. Dev servers check Host
   * and Origin against localhost (Vite's allowedHosts, Next.js' allowedDevOrigins, Angular's
   * allowedHosts); the page's real origin (a sandbox, or a site such as GitHub Pages) is not one.
   */
  private localOrigin(port: number): string {
    return `http://localhost:${this.appPort ?? port}`;
  }

  /**
   * A redirect's absolute URL of the server that answered (http://localhost:<port>/…) as a path on the
   * page's origin, where that server is. Another server's URL stays absolute: the browser asks for it
   * and the service worker serves it from that server (sw.js), where a bare path would reach this one.
   */
  private unlocalize(url: string, port: number | null | undefined): string {
    const m = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::(\d+))?(?=[/?#]|$)/.exec(url);
    return m && port != null && Number(m[1] ?? 80) === port ? url.slice(m[0].length) || '/' : url;
  }

  /**
   * The CORS and CORP headers of a server's answer to the page's request by its localhost URL, as the
   * page's browser on the developer's machine would judge them. The page's own server (its port) is
   * the page's origin there: it may use the answer as its own (a module script, a font). Another port
   * is another origin: the server's own Access-Control-Allow-Origin decides, the page's localhost origin
   * in it (what the server saw as Origin, localize) read as the page's real origin, and nothing granted
   * that it did not grant. CORP same-site is met by any localhost port; same-origin only by the page's.
   * The program's own fetch() is Node's, which checks no CORS: its answers are granted.
   */
  private crossPort(headers: [string, string][], port: number, fromProgram: boolean): [string, string][] {
    const own = fromProgram || port === (this.appPort ?? port);
    // A field sent more than once is its values joined, as the browser reads it (a doubled
    // Access-Control-Allow-Origin then matches no origin).
    const lower = (name: string) => {
      const values = headers.filter(([k]) => k.toLowerCase() === name).map(([, v]) => v);
      return values.length ? values.join(', ') : undefined;
    };
    const keep = headers.filter(([k]) => !/^(access-control-allow-origin|access-control-allow-credentials|cross-origin-resource-policy)$/i.test(k));
    if (own) return [...keep, ['access-control-allow-origin', location.origin], ['access-control-allow-credentials', 'true'], ['cross-origin-resource-policy', 'cross-origin']];
    const allowOrigin = lower('access-control-allow-origin');
    const credentials = lower('access-control-allow-credentials');
    const out: [string, string][] = [...keep, ['cross-origin-resource-policy', lower('cross-origin-resource-policy')?.trim().toLowerCase() === 'same-origin' ? 'same-origin' : 'cross-origin']];
    // Judged against the page's localhost origin (what the server saw): that is the page's real
    // origin, * stays *, and any other value grants nothing, also one that happens to be the real one.
    if (allowOrigin !== undefined) {
      const allow = allowOrigin.trim();
      out.push(['access-control-allow-origin', allow === this.localOrigin(port) ? location.origin : allow === '*' ? '*' : allow === location.origin ? 'null' : allowOrigin]);
    }
    if (credentials !== undefined) out.push(['access-control-allow-credentials', credentials]);
    return out;
  }

  /** Origin or Referer from the page, rewritten to localOrigin. */
  private localize(value: string, port: number): string {
    return value === location.origin || value.startsWith(location.origin + '/') ? this.localOrigin(port) + value.slice(location.origin.length) : value;
  }

  /**
   * Forwards a request from the service worker to the server on `port`; the response streams back over
   * `reply`. `byLocalUrl`: the page asked for the server by its localhost URL (/__sandburg_backend/<port>/…).
   */
  request(port: number, request: BridgedRequest, reply: BridgeReply, byLocalUrl = false): number | null {
    // A program that only exited may leave child processes serving (see 'exit'); one that failed (also
    // after it exited: the page's compiler, a WebAssembly thread) may never answer.
    const gone = this.terminated ? `${this.label} stopped` : this.failure ? `${this.label} crashed: ${this.failure.message.split('\n')[0]}` : null;
    if (gone) {
      reply.postMessage({ type: 'error', message: gone });
      reply.close();
      return null;
    }
    const id = this.nextId++;
    this.pending.set(id, reply);
    this.answering.set(id, { port, byLocalUrl });
    if (request.fromProgram) this.fromProgram.add(id);
    this.lastActivity = this.lastRequest = performance.now();
    this.sent.set(id, this.lastRequest);
    // No Accept-Encoding: the browser does not decode compressed bodies of service-worker Responses.
    const headers: [string, string][] = request.headers
      .filter(([k]) => !/^(cookie|accept-encoding|host)$/i.test(k))
      .map(([k, v]) => (/^(origin|referer)$/i.test(k) ? [k, this.localize(v, port)] : [k, v]));
    // The page's cookies, as its browser sends them; not with the program's own fetch(), as Node's sends none.
    if (document.cookie && !request.fromProgram) headers.push(['cookie', document.cookie]);
    // The server is at localhost:<port>, as on the developer's machine (a service worker's request carries no Host).
    headers.push(['host', `localhost:${port}`]);
    this.send({ type: 'request', id, port, method: request.method, url: request.url, headers, body: request.body }, request.body ? [request.body] : []);
    return id;
  }

  /**
   * Gives up on a request still waiting for (the rest of) its answer, as a client that went away: its
   * server learns it, and it no longer counts as in flight (activity()). Its reply port is the caller's.
   */
  private cancel(id: number | null): void {
    if (id === null || !this.pending.delete(id)) return;
    this.sent.delete(id);
    this.answering.delete(id);
    this.fromProgram.delete(id);
    this.send({ type: 'request-cancel', id });
  }

  /**
   * Connects an app frame's WebSocket (ws-shim.js) to the server on `port`: the port carries
   * send/close from the page and open/message/close back.
   */
  connectWebSocket(port: number, url: string, protocols: string[], channel: MessagePort): void {
    const gone = this.terminated ? `${this.label} stopped` : this.failure ? `${this.label} crashed: ${this.failure.message.split('\n')[0]}` : null;
    if (gone) {
      channel.postMessage({ type: 'close', code: 1006, reason: gone, wasClean: false, error: true });
      channel.close();
      return;
    }
    const id = this.nextId++;
    this.sockets.set(id, channel);
    const target = new URL(url);
    const headers: [string, string][] = [
      ['host', `localhost:${port}`],
      ['origin', this.localOrigin(port)],
      ['user-agent', navigator.userAgent],
    ];
    if (document.cookie) headers.push(['cookie', document.cookie]);
    channel.onmessage = (e) => {
      const m = e.data as { type: 'send'; data: string | ArrayBuffer } | { type: 'close'; code?: number; reason?: string };
      if (m.type === 'send') this.send({ type: 'ws-send', id, data: m.data }, typeof m.data === 'string' ? [] : [m.data]);
      else this.send({ type: 'ws-close', id, code: m.code, reason: m.reason });
    };
    this.send({ type: 'ws-open', id, port, url: target.pathname + target.search, headers, protocols });
  }

  /** Writes a project file in the running program's file system (dev servers' watchers pick it up). */
  writeFile(path: string, content: string): void {
    this.send({ type: 'write-file', path, content });
  }

  /** The project's files whose path matches `match` (a regular expression's source), outside node_modules and dot directories, as base64. */
  readTree(match: string): Promise<Record<string, CacheFile>> {
    if (this.terminated || this.failure) return Promise.reject(this.failure ?? new Error(`${this.label} stopped`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.trees.set(id, { resolve, reject });
      this.send({ type: 'read-tree', id, match });
    });
  }

  /**
   * The project's files the runtime's processes have read (null when they are not recorded), and
   * whether each package is installed where its file imports it from (see Vfs.trackReads, installedFrom);
   * null when the runtime does not answer within `timeoutMs` (it is not waited for after that).
   */
  projectReads(packages: { name: string; from: string }[], timeoutMs = 3_000): Promise<{ reads: string[] | null; installed: boolean[] } | null> {
    if (this.terminated || this.failure) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.projectReadsAnswers.delete(id);
        resolve(null);
      }, timeoutMs);
      this.projectReadsAnswers.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      this.send({ type: 'project-reads', id, packages });
    });
  }

  /** How many project-reads answers are still awaited (tests). */
  get projectReadsWaiting(): number {
    return this.projectReadsAnswers.size;
  }

  /**
   * A dev server's cache under project directories (see node-runtime/cache-tree.ts): its files, and
   * with `bytes` their bytes as a bundle; with `ifChanged`, null when no file under the directories
   * run() tracks changed since the program started.
   */
  readCache(dirs: string[], { bytes, ifChanged = false }: { bytes: boolean; ifChanged?: boolean }): Promise<CacheSnapshot | null> {
    if (this.terminated || this.failure) return Promise.resolve(null);
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.caches.set(id, resolve);
      this.send({ type: 'read-cache', id, dirs, bytes, ifChanged });
    });
  }

  /**
   * Sends the program a signal, as a terminal's Ctrl-C would, and waits for it to exit (at most
   * `timeoutMs`): whether it did (not when it has no listener for the signal). Sandburg's next dev
   * persists Turbopack's cache as SIGTERM stops it. Its runtime keeps running (readCache answers),
   * until terminate().
   */
  stop(signal: 'SIGTERM' | 'SIGINT', timeoutMs: number): Promise<boolean> {
    if (this.exitCode !== null) return Promise.resolve(true);
    if (this.terminated || this.failure) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (exited: boolean) => {
        clearTimeout(timer);
        resolve(exited);
      };
      const timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((w) => w !== done);
        resolve(false);
      }, timeoutMs);
      this.exitWaiters.push(done);
      this.send({ type: 'signal', name: signal });
    });
  }

  /** Stops the runtime: requests still waiting, and any sent after, are answered with an error. */
  terminate(): void {
    this.terminated = true;
    this.abort.abort();
    this.sideCompiledPort?.close();
    this.sideCompiledPort = null;
    this.crashes.close();
    this.worker.terminate();
    this.settlePending(`${this.label} stopped`);
  }

  /**
   * Whether the app's servers are working: requests still being answered, and how long since the
   * runtime last said anything (a response, a log line). Checks stop waiting for an assertion that
   * keeps failing once the runtime is idle: nothing is still coming.
   */
  activity(): Activity {
    const now = performance.now();
    let newestMs = Infinity;
    for (const t of this.sent.values()) newestMs = Math.min(newestMs, now - t);
    return {
      inflight: this.pending.size,
      idleMs: Math.round(now - this.lastActivity),
      sinceRequestMs: Math.round(now - this.lastRequest),
      newestInflightMs: this.pending.size ? Math.round(newestMs) : null,
    };
  }

  private onMessage(m: FromWorker, opts: NodeProcessOptions) {
    this.lastActivity = performance.now();
    switch (m.type) {
      case 'log': {
        // Whole lines: a program may write a line in pieces (concurrently writes its "[name] " prefix first).
        const text = this.partial[m.stream] + m.text;
        const end = text.lastIndexOf('\n');
        this.partial[m.stream] = text.slice(end + 1);
        if (end >= 0) for (const line of text.slice(0, end).split('\n')) opts.log(m.stream, line);
        if (this.partial[m.stream].length > 65536) {
          opts.log(m.stream, this.partial[m.stream]);
          this.partial[m.stream] = '';
        }
        break;
      }
      case 'ready':
        this.ready = true;
        break;
      case 'listening':
        // TCP ports only (the runtime keeps servers on local sockets to itself).
        if (typeof m.port !== 'number') break;
        // A port the system picked (port 0) is a tool's probe or internal server, gone by the time the
        // page asks it for anything (@nuxt/cli 4 probes before it starts): the app's only if nothing
        // else listens a while later.
        if (m.ephemeral) {
          const port = m.port;
          setTimeout(() => {
            if (!this.ports.length) {
              this.ports.push(port);
              for (const w of this.waiters) w();
            }
          }, EPHEMERAL_PATIENCE_MS);
        } else if (!this.ports.includes(m.port)) this.ports.push(m.port);
        break;
      case 'cache':
        if (tracing() && m.bundle) traceTransfer({ hop: 'runtime→page postMessage', what: 'cache', bytes: m.bundle.byteLength, encoding: 'binary', ms: 0 });
        this.caches.get(m.id)?.(m.unchanged ? null : { files: m.files, bundle: m.bundle });
        this.caches.delete(m.id);
        break;
      case 'tree':
        if (tracing()) traceTransfer({ hop: 'runtime→page postMessage', what: 'tree', bytes: Object.values(m.files).reduce((n, f) => n + f.base64.length, 0), encoding: 'base64', ms: 0 });
        this.trees.get(m.id)?.resolve(m.files);
        this.trees.delete(m.id);
        break;
      case 'project-reads':
        this.projectReadsAnswers.get(m.id)?.({ reads: m.reads, installed: m.installed });
        this.projectReadsAnswers.delete(m.id);
        break;
      case 'process-exit':
        this.failedCommands.push({ command: m.command, code: m.code, stderr: m.stderr });
        break;
      case 'starting':
        this.starting = m.count;
        this.startingSince = Date.now();
        for (const w of this.waiters) w();
        break;
      case 'fatal':
        // The runtime could not load one of its own parts, or a WebAssembly thread crashed:
        // not the app's code (classify matches the message).
        if (m.trap) this.fail(new AdapterError('INTERNAL', [m.message, ...(m.stack ?? '').split('\n').slice(1)].join('\n').trim()));
        else this.fail(new AdapterError(m.message.startsWith('runtime asset failed to load') ? 'INTERNAL' : 'APP', m.stack ?? m.message));
        break;
      case 'exit':
        // Not every request is gone with it: servers of child processes it started keep answering
        // (the runtime answers those of its own servers with an error).
        this.exitCode = m.code;
        for (const w of this.exitWaiters.splice(0)) w(true);
        if (!this.ports.length) this.fail(new AdapterError('APP', `${this.label} exited with code ${m.code} before it started listening`));
        break;
      case 'signal-listeners':
        // Only a parent runtime's kill() reads them: stop() sends its signal either way.
        break;
      case 'signalled':
        // No listener for stop()'s signal: nothing stops (the runtime is terminated after).
        for (const w of this.exitWaiters.splice(0)) w(false);
        break;
      case 'response-start':
      case 'response-full': {
        // Only for a request of the page's: not one the page no longer waits for (nor another runtime's).
        const reply = this.pending.get(m.id);
        if (!reply) break;
        // Cookies a server answers the page with are the page's; those it answers the program's fetch() with are not.
        if (!this.fromProgram.has(m.id)) for (const [k, v] of m.headers) if (k.toLowerCase() === 'set-cookie') applyCookie(v);
        // A redirect to the server's own address (built from Host, now localhost) stays on the page's origin.
        const target = this.answering.get(m.id);
        let headers = m.headers.map(([k, v]): [string, string] => [k, k.toLowerCase() === 'location' ? this.unlocalize(v, target && !target.byLocalUrl ? target.port : null) : v]);
        if (target?.byLocalUrl) headers = this.crossPort(headers, target.port, this.fromProgram.has(m.id));
        if (m.type === 'response-start') {
          reply.postMessage({ type: 'start', status: m.status, statusText: m.statusText, headers });
          break;
        }
        // The whole response at once (see request() in worker.ts).
        reply.postMessage({ type: 'full', status: m.status, statusText: m.statusText, headers, body: m.body }, [m.body]);
        reply.close();
        this.pending.delete(m.id);
        this.sent.delete(m.id);
        this.answering.delete(m.id);
        this.fromProgram.delete(m.id);
        break;
      }
      case 'ws-accept':
        this.sockets.get(m.id)?.postMessage({ type: 'open', protocol: m.protocol, extensions: m.extensions });
        break;
      case 'ws-message':
        this.sockets.get(m.id)?.postMessage({ type: 'message', data: m.data }, typeof m.data === 'string' ? [] : [m.data]);
        break;
      case 'ws-reject': {
        opts.log('stderr', `WebSocket connection refused (${m.status}): ${m.message}`);
        const port = this.sockets.get(m.id);
        if (port) {
          port.postMessage({ type: 'close', code: 1006, reason: '', wasClean: false, error: true });
          port.close();
          this.sockets.delete(m.id);
        }
        break;
      }
      case 'ws-closed': {
        const port = this.sockets.get(m.id);
        if (port) {
          port.postMessage({ type: 'close', code: m.code, reason: m.reason, wasClean: m.wasClean });
          port.close();
          this.sockets.delete(m.id);
        }
        break;
      }
      case 'response-chunk':
        this.pending.get(m.id)?.postMessage({ type: 'chunk', chunk: m.chunk }, [m.chunk.buffer]);
        break;
      case 'response-end':
        this.pending.get(m.id)?.postMessage({ type: 'end' });
        this.pending.get(m.id)?.close();
        this.pending.delete(m.id);
        this.sent.delete(m.id);
        this.answering.delete(m.id);
        this.fromProgram.delete(m.id);
        break;
      case 'response-error':
        this.pending.get(m.id)?.postMessage({ type: 'error', message: m.message });
        this.pending.get(m.id)?.close();
        this.pending.delete(m.id);
        this.sent.delete(m.id);
        this.answering.delete(m.id);
        this.fromProgram.delete(m.id);
        break;
      // The page's runtime is started with init right away, and has no parent for process.send();
      // the page sends requests with their whole body (a streamed one's server says what it read).
      case 'booted':
      case 'message':
      case 'response-read':
      case 'response-info':
        break;
    }
    for (const w of this.waiters) w();
  }

  /** Rejects when the program fails, at any point (the page waits on it while the app loads). */
  failed(): Promise<never> {
    return this.until(() => false) as Promise<never>;
  }

  /** Ends the wait for the program (listening(), pagePort()) with an error. */
  fail(e: Error) {
    this.failure ??= e;
    this.settlePending(`${this.label} crashed: ${e.message.split('\n')[0]}`);
    for (const w of this.waiters) w();
  }

  /** Answers the requests still waiting with an error: the runtime that would have answered them is gone. */
  private settlePending(message: string) {
    for (const reply of this.pending.values()) {
      reply.postMessage({ type: 'error', message });
      reply.close();
    }
    this.pending.clear();
    this.sent.clear();
    this.answering.clear();
    this.fromProgram.clear();
    for (const { reject } of this.trees.values()) reject(new Error(message));
    this.trees.clear();
    for (const resolve of this.caches.values()) resolve(null);
    this.caches.clear();
    for (const resolve of this.projectReadsAnswers.values()) resolve(null);
    this.projectReadsAnswers.clear();
    for (const resolve of this.exitWaiters.splice(0)) resolve(false);
    for (const port of this.sockets.values()) {
      port.postMessage({ type: 'close', code: 1006, reason: message, wasClean: false });
      port.close();
    }
    this.sockets.clear();
  }

  private until(cond: () => boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const check = () => {
        if (cond()) {
          this.waiters.delete(check);
          resolve();
        } else if (this.failure) {
          this.waiters.delete(check);
          reject(this.failure);
        }
      };
      this.waiters.add(check);
      check();
    });
  }
}

/** Which port of the runtime an app WebSocket URL goes to: same-origin → `samePort`, localhost:<port> → that port. */
export function webSocketPort(url: string, ports: number[], samePort: (path: string) => number | null): number | null {
  const u = new URL(url);
  if (u.host === location.host) return samePort(u.pathname + u.search);
  if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])$/.test(u.hostname)) {
    const port = Number(u.port || (u.protocol === 'wss:' ? 443 : 80));
    return ports.includes(port) ? port : null;
  }
  return null;
}

/** Lets app pages open WebSockets through the host page (ws-shim.js calls window.top.__sandburgWs). */
export function exposeWebSockets(route: (url: string) => { proc: NodeProcess; port: number } | null): void {
  window.__sandburgWs = (url: string, protocols: string[], channel: MessagePort) => {
    const target = route(url);
    if (!target) return false;
    target.proc.connectWebSocket(target.port, url, protocols, channel);
    return true;
  };
}

/** Applies a Set-Cookie header to the sandbox origin (a service worker cannot). HttpOnly cannot be honored. */
function applyCookie(header: string) {
  const [pair, ...attrs] = header.split(';');
  const kept = attrs.map((a) => a.trim()).filter((a) => !/^(httponly|secure)$/i.test(a));
  document.cookie = [pair.trim(), ...kept].join('; ');
}
