/**
 * How a runtime gets files from the host and the page: bundles and files downloaded on the side,
 * synchronous requests, files the host sends ahead, the file channel and its digests, and the page's
 * compiler (ADR 0029).
 * The preload bundle and its shared copy stay in worker.ts, which init sets up.
 */
import { NativeMessageChannel, nativePostMessage } from './message-ports.ts';
import { traceTransfer } from '../transfer-trace.ts';
import { ANSWER_HEADER, FILE_CHANNEL_NAME, MAILBOX_BYTES, MAILBOX_HEADER as CHANNEL_MAILBOX_HEADER, MAX_BODY, MAX_FRAME, POST_HEADER } from '../file-channel.ts';
import { bundleHeader } from '../bundle-format.ts';
import { SPAWN_HELPER } from './sync-child.ts';
import { prefetched, thread, installKey, base, preloadUrl, sharedFile, preloaded, shared, loadPreload, compileCache, vfs, pageCompiler, pack, nodeModulesIndex, projectRoot } from './worker.ts';
import { norm } from './vfs.ts';

let installedRequests = 0;

const PRELOAD_AFTER = 0;

const PRELOAD_AFTER_THREAD = 40;

/** The files of a bundle (a little-endian u32 header length, a JSON header [[mode, path, length], …], the bytes). */
export function readBundle(url: string): [string, Uint8Array, string][] {
  const ahead = prefetchedBody(url);
  if (ahead) return bundleFiles(ahead);
  const res = requestSync(url, true);
  if (res.status !== 200) return [];
  return bundleFiles(res.body as Uint8Array);
}

/**
 * Whether the page is still downloading a bundle and files can be asked for over the file channel
 * meanwhile: the host predicts a never-run install's first bundle, which can take seconds (ADR
 * 0026), and the runtime would wait for all of it; it loads what it needs one file at a time
 * instead (the host's prediction transforms those first), and reads the bundle once it is there.
 */
let waitedForChannel = false;

function stillDownloading(url: string): boolean {
  const sab = prefetched[url];
  if (!sab || Atomics.load(new Int32Array(sab, 0, 1), 0) !== 0 || !channel) return false;
  // The channel opens as the runtime starts: worth one short wait (a host without one may not answer).
  const ready = new Int32Array(channel.ready);
  if (!waitedForChannel) Atomics.wait(ready, 0, 0, 100);
  waitedForChannel = true;
  return Atomics.load(ready, 0) === 1;
}

/** A bundle the page downloaded, in its shared memory (not copied), once it has; null if it failed or was not asked for. */
export function prefetchedBody(url: string): Uint8Array | null {
  const sab = prefetched[url];
  if (!sab) return null;
  delete prefetched[url];
  const state = new Int32Array(sab, 0, 2);
  const t0 = performance.now();
  if (Atomics.wait(state, 0, 0, 60_000) === 'timed-out' || Atomics.load(state, 0) !== 1) return null;
  traceTransfer({ hop: 'runtime waits for prefetch', what: url, bytes: Atomics.load(state, 1), encoding: 'shared', ms: performance.now() - t0 });
  return new Uint8Array(sab, 8, Atomics.load(state, 1));
}

export function bundleFiles(bytes: Uint8Array): [string, Uint8Array, string][] {
  const { header, body } = bundleHeader<[string, string, number]>(bytes);
  const files: [string, Uint8Array, string][] = [];
  let at = body;
  for (const [mode, rel, size] of header) {
    // A negative size names a file that is not in the bundle (see downloadOnSide).
    if (size < 0) {
      downloadOnSide(mode, rel, -size);
      continue;
    }
    files.push([rel, bytes.subarray(at, at + size), mode]);
    at += size;
  }
  return files;
}

/**
 * Large installed files the preload bundle only names (WebAssembly binaries: swc's is 30 MB), which
 * the program reads later with a synchronous request each (~0.3 s for swc's). The digest helper
 * downloads them into shared memory as soon as the bundle is read, and a read waits for what is left
 * of the download instead of making it. Only a program's runtime does (not its threads).
 */
const onSide = new Map<string, { state: Int32Array; shared: SharedArrayBuffer; byPage?: boolean }>();
/** Files no read will take from a download on the side (see compiledInstalled), by key. */
const releasedSide = new Set<string>();

function downloadOnSide(mode: string, rel: string, size: number): void {
  if (thread || !installKey) return;
  // A binary whose module a loader took (compiledInstalled): its download is not needed.
  if (releasedSide.has(`${mode}/${rel}`)) return;
  // One the page is downloading already (sideFiles in adapters/node/browser.ts), and compiling.
  const byPage = prefetched[`${base}/nm/${installKey}/${mode}/${rel}?side=1`];
  if (byPage) {
    // Its memory is the read's now (onSide), released once read.
    delete prefetched[`${base}/nm/${installKey}/${mode}/${rel}?side=1`];
    onSide.set(`${mode}/${rel}`, { state: new Int32Array(byPage, 0, 2), shared: byPage, byPage: true });
    if (rel.endsWith('.wasm')) compiledEntry(`${mode}/${rel}`);
    return;
  }
  if (!digester) return;
  try {
    const shared = new SharedArrayBuffer(8 + size);
    onSide.set(`${mode}/${rel}`, { state: new Int32Array(shared, 0, 2), shared });
    const compiled = rel.endsWith('.wasm') ? compileOnSide(`${mode}/${rel}`) : undefined;
    nativeWorkerPost.call(digester.worker, { fetch: new URL(`${base}/nm/${installKey}/${mode}/${rel}?side=1`, workerHref).href, shared, compiled }, { transfer: compiled ? [compiled] : [] });
  } catch {
    onSide.delete(`${mode}/${rel}`);
  }
}

/**
 * WebAssembly binaries downloaded on the side, compiled by the helper (or the page) as they
 * download: by file, the module once it is compiled (null until then, or if it did not compile),
 * and the bytes it was compiled of, known once the program reads the file (the download's shared
 * memory, which the program never has: it reads a copy). Programs compile such a binary
 * synchronously as they load it (`new WebAssembly.Module(fs.readFileSync(…))`: napi-rs' loaders,
 * wasm-bindgen's), which takes the runtime's thread for all of it: Turbopack's 146 MB, ~0.7 s,
 * against ~0.3 s for the helper's, which also starts as the download does. The runtime's
 * WebAssembly.Module answers with the helper's module for exactly the same bytes, and Next.js waits
 * for it before it loads its bindings (sandburgWasmCompiled, see SOURCE_PATCHES in
 * adapters/node/install-rules.ts).
 */
const compiledOnSide = new Map<string, CompiledEntry>();
const COMPILE_WAIT_MS = 3000;
type CompiledEntry = { module: WebAssembly.Module | null; bytes: Uint8Array | null; settled: boolean; done: Promise<void>; settle(module: unknown): void };

/** The entry of the binary at `key` (`f/<path>`), made on first use: by the runtime's download, or the page's answer. */
function compiledEntry(key: string): CompiledEntry {
  let entry = compiledOnSide.get(key);
  if (entry) return entry;
  let resolve!: () => void;
  const made: CompiledEntry = {
    module: null,
    bytes: null,
    settled: false,
    done: new Promise<void>((r) => (resolve = r)),
    settle(module) {
      if (module instanceof WebAssembly.Module) made.module = module;
      // No module: nothing to compare the download's bytes with, which go.
      else made.bytes = null;
      made.settled = true;
      resolve();
    },
  };
  compiledOnSide.set(key, made);
  installCompiledModules();
  return made;
}

/** A port for the helper's module of the binary at `key` (see the fetch message of DIGEST_HELPER). */
function compileOnSide(key: string): MessagePort | undefined {
  if (compiledOnSide.has(key)) return undefined;
  const entry = compiledEntry(key);
  const pair = new NativeMessageChannel();
  pair.port1.onmessage = ({ data }: MessageEvent<WebAssembly.Module | null>) => {
    pair.port1.close();
    entry.settle(data);
  };
  return pair.port2;
}

/**
 * The page's modules of the binaries it downloads (init.sideCompiled), as { rel, module }: waited
 * for from the start, as the program may load its bindings before it has read the preload bundle
 * that names them.
 */
export function useSideCompiled(port: MessagePort): void {
  const prefix = `${base}/nm/${installKey}/f/`;
  for (const url of Object.keys(prefetched)) if (url.startsWith(prefix) && url.endsWith('.wasm?side=1')) compiledEntry(`f/${url.slice(prefix.length, -'?side=1'.length)}`);
  port.onmessage = ({ data }: MessageEvent<{ rel: string; module: WebAssembly.Module | null }>) => compiledEntry(`f/${data.rel}`).settle(data.module);
}

/** Whether two byte ranges are the same, compared 4 bytes at a time where both are aligned for it. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let i = 0;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const words = a.length >>> 2;
    const wa = new Uint32Array(a.buffer, a.byteOffset, words);
    const wb = new Uint32Array(b.buffer, b.byteOffset, words);
    for (; i < words; i++) if (wa[i] !== wb[i]) return false;
    i = words << 2;
  }
  for (; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

let modulesInstalled = false;
function installCompiledModules(): void {
  if (modulesInstalled) return;
  modulesInstalled = true;
  const Native = WebAssembly.Module;
  const compiled = (source: unknown): WebAssembly.Module | null => {
    const bytes = ArrayBuffer.isView(source) ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : source instanceof ArrayBuffer || source instanceof SharedArrayBuffer ? new Uint8Array(source) : null;
    if (!bytes) return null;
    // A module only for the very bytes it was compiled of: a program may change its copy, or read another binary of the same size.
    for (const entry of compiledOnSide.values()) if (entry.module && entry.bytes && sameBytes(entry.bytes, bytes)) return entry.module;
    return null;
  };
  const Module = function Module(this: unknown, source: BufferSource, ...options: unknown[]) {
    if (!new.target) throw new TypeError("WebAssembly.Module must be invoked with 'new'");
    // Compile options (builtins, importedStringConstants) change the module: compiled here, with them.
    if (options.length && options[0] !== undefined) return Reflect.construct(Native, [source, ...options], new.target === Module ? Native : new.target);
    return compiled(source) ?? Reflect.construct(Native, [source], new.target === Module ? Native : new.target);
  } as unknown as typeof WebAssembly.Module;
  Object.setPrototypeOf(Module, Native);
  Module.prototype = Native.prototype;
  Object.defineProperty(WebAssembly, 'Module', { value: Module, writable: true, configurable: true, enumerable: false });
  // The module of an installed binary, for a loader that would read it only to compile it (see
  // compiledInstalled): undefined to read it as usual.
  Object.defineProperty(globalThis, Symbol.for('sandburg.compiledWasm'), {
    value: (path: unknown) => (typeof path === 'string' ? (compiledInstalled(path) ?? undefined) : undefined),
    configurable: true,
  });
  // What Next.js awaits before it loads its bindings: the compiles under way, COMPILE_WAIT_MS at most.
  Object.defineProperty(globalThis, Symbol.for('sandburg.wasmCompiled'), {
    value: () => {
      // The program's timer, which keeps it alive while it waits (the helper's answer does not).
      return new Promise<void>((resolve) => {
        const timer = globalThis.setTimeout(resolve, COMPILE_WAIT_MS);
        void Promise.all([...compiledOnSide.values()].map((e) => e.done)).then(() => {
          globalThis.clearTimeout(timer);
          resolve();
        });
      });
    },
    configurable: true,
  });
}

/**
 * The module compiled of the installed file at `path` (absolute), once compiled, for a loader that
 * would read the file only to compile it: Turbopack's (`new WebAssembly.Module(fs.readFileSync(…))`,
 * see SOURCE_PATCHES in adapters/node/install-rules.ts). The read cost a copy of all of it (146 MB,
 * ~0.09 s of the runtime's thread), and WebAssembly.Module a comparison with the download (~0.07 s)
 * to know the program had not changed its copy. Here there is no copy: the module is of the very
 * file the host serves at that path, and only for a file still as the host serves it (Vfs.isInstalled),
 * so a read would have got the same bytes. The download's memory goes: no read needs it now.
 */
function compiledInstalled(path: string): WebAssembly.Module | null {
  const root = `${projectRoot}/`;
  // Only a normal path: one fs would resolve differently (through a file, say) is read as usual.
  if (thread || !path.startsWith(root) || norm(path) !== path || !vfs.isInstalled(path)) return null;
  const key = `f/${path.slice(root.length)}`;
  const module = compiledOnSide.get(key)?.module;
  if (!module) return null;
  // Its download goes, wherever it is: taken for a read (onSide), or still the page's, if the
  // preload bundle that names it has not been read yet (prefetched; see downloadOnSide).
  releasedSide.add(key);
  onSide.delete(key);
  delete prefetched[`${base}/nm/${installKey}/${key}?side=1`];
  // A read all the same: the next run's preload bundle names the binary, for the page to download and compile it.
  noteRead(key);
  return module;
}

/**
 * A file downloaded on the side (a copy: decoders do not read shared memory), or null to request it.
 * The download's state: 0 asked for, 4 downloading, 1 downloaded, 2 failed, 3 taken by the runtime.
 * Waited for only if the helper runs: one that has not started yet may not start while the runtime
 * blocks (see preparedHelper), so the runtime takes the file itself, and the helper, once it starts,
 * does not download it again (a second request for rolldown's 11 MB binary).
 */
function downloadedOnSide(key: string): Uint8Array | null {
  const side = onSide.get(key);
  if (!side) return null;
  onSide.delete(key);
  // The page's download (prefetchBundle: 0 under way, 1 done, 2 failed), waited for SIDE_WAIT_MS at
  // most: then the file is requested as any other, whatever becomes of that download.
  if (side.byPage) {
    const deadline = performance.now() + SIDE_WAIT_MS;
    for (let now = performance.now(); now < deadline && Atomics.load(side.state, 0) === 0; now = performance.now()) Atomics.wait(side.state, 0, 0, deadline - now);
    return Atomics.load(side.state, 0) === 1 ? sideBytes(key, side.shared) : null;
  }
  const running = !!digester && Atomics.load(digester.state, 1) === 1;
  if (!running && Atomics.compareExchange(side.state, 0, 0, 3) === 0) return null;
  const deadline = performance.now() + SIDE_WAIT_MS;
  for (let now = performance.now(); now < deadline; now = performance.now()) {
    const state = Atomics.load(side.state, 0);
    if (state !== 0 && state !== 4) break;
    Atomics.wait(side.state, 0, state, deadline - now);
  }
  // Still not started when the wait ran out: taken, so a helper that starts later does not download it too.
  Atomics.compareExchange(side.state, 0, 0, 3);
  if (Atomics.load(side.state, 0) !== 1) return null;
  return sideBytes(key, side.shared);
}

/** How long a read waits for a download on the side before it requests the file itself. */
const SIDE_WAIT_MS = 60_000;

/** A downloaded file's bytes, a copy for the program; a binary being compiled keeps the download's own (see compiledOnSide). */
function sideBytes(key: string, shared: SharedArrayBuffer): Uint8Array {
  const bytes = new Uint8Array(shared, 8, Atomics.load(new Int32Array(shared, 0, 2), 1));
  const compiling = compiledOnSide.get(key);
  // Kept only for a module that is, or may yet be, compiled of them.
  if (compiling && (compiling.module || !compiling.settled)) compiling.bytes = bytes;
  const copy = bytes.slice();
  handedOver.add(copy);
  return copy;
}

/** Bytes made for the one read that asked for them (sideBytes' copies), held by no one else: the reader may keep them (Vfs.readOwn). */
const handedOver = new WeakSet<Uint8Array>();
export const handedOverBytes = (data: Uint8Array): boolean => handedOver.has(data);

export function syncGet(url: string, binary: boolean): { status: number; body: Uint8Array | string } {
  if (preloadUrl && installKey && url.startsWith(`${base}/nm/${installKey}/`)) {
    const key = url.slice(base.length + installKey.length + 5);
    let own = sharedFile(key);
    // A miss in the shared bundle is a miss in the bundle: it is this install's, as loadPreload's would be.
    if (!own && !preloaded && !shared && ++installedRequests > (thread ? PRELOAD_AFTER_THREAD : PRELOAD_AFTER) && !stillDownloading(preloadUrl)) {
      loadPreload();
      // A bundle in shared memory (the page downloaded it) is read there.
      own = sharedFile(key);
    }
    if (own) {
      noteRead(key);
      return { status: 200, body: binary ? own : new TextDecoder().decode(own) };
    }
    const hit = preloaded?.get(key);
    if (hit) {
      noteRead(key);
      return { status: 200, body: binary ? hit.slice() : new TextDecoder().decode(hit) };
    }
    const side = downloadedOnSide(key);
    // Read only now: the helper's download is not a read (see the side=1 request in adapters/node/index.ts).
    if (side) noteRead(key);
    if (side) return { status: 200, body: binary ? side : new TextDecoder().decode(side) };
    const early = sentAhead(key, url);
    if (early) return { status: 200, body: binary ? early : new TextDecoder().decode(early) };
    // A file over the channel's bound (a WebAssembly binary, Vite's largest chunk) over HTTP at once:
    // the host would read or transform it for the channel, answer that it is too large (status 0),
    // and read it again for HTTP (rolldown's 11 MB binary: ~100 ms of the host's thread, twice a run).
    if ((nodeModulesIndex?.[key.slice(2)] ?? 0) >= MAX_BODY) return httpSync(url, binary);
    const res = key.startsWith('f/') ? readAhead(url, key.slice(2)) : key.startsWith('t/') ? withPushed(url) : null;
    if (res) return { status: res.status, body: binary ? res.body : new TextDecoder().decode(res.body) };
  }
  return requestSync(url, binary);
}

/**
 * The preload bundle's files this runtime read, told to the host in batches over the file channel
 * (over HTTP once it has closed, or if it never opened): a bundle holds every file runs of the
 * install ever loaded (and what was predicted for its first run), and a warm next-app-router run
 * read 16 of its 43 MB; the host's next bundle for the install holds what runs read (see markRead
 * in adapters/node/index.ts).
 */
const reads = new Set<string>();
let unreported: string[] = [];
let reportTimer: ReturnType<typeof setTimeout> | null = null;
let unreportedLength = 0;
/** Files per report. */
const REPORT_BATCH = 100;
/**
 * A report's files, encoded: a report is one text frame of the file channel, which the host closes
 * on a frame over MAX_FRAME (64 KB); the rest of the frame is the report's URL. 100 long paths were
 * over it.
 */
const REPORT_MAX = MAX_FRAME - 1024;

function noteRead(key: string): void {
  if (!channel || !installKey || reads.has(key)) return;
  reads.add(key);
  const length = encodeURIComponent(key).length + 3; // and a newline, %0A
  if (length > REPORT_MAX) return;
  if (unreportedLength + length > REPORT_MAX) reportReads();
  unreported.push(key);
  unreportedLength += length;
  if (unreported.length >= REPORT_BATCH) reportReads();
  else reportTimer ??= nativeSetTimeout(reportReads, 500);
}

function reportReads(): void {
  // The browser's: it was set with the browser's setTimeout (not the program's timers).
  if (reportTimer) nativeClearTimeout(reportTimer);
  reportTimer = null;
  const keys = unreported;
  unreported = [];
  unreportedLength = 0;
  if (keys.length) channel?.post({ note: `${base}/nm/${installKey}/read?files=${encodeURIComponent(keys.join('\n'))}` });
}

/**
 * Installed files the host sent ahead with another (see readAhead in src/adapters/node/index.ts),
 * by "mode/path", until they are read; at most AHEAD_MAX bytes. `covered` holds, by directory, the
 * ranges of file names (first, last) that answers covered, sorted: a name in one is not asked for
 * ahead again (the host left it out), and an answer stops at the next range.
 */
const ahead = new Map<string, Uint8Array>();

const covered = new Map<string, [string, string][]>();

let aheadBytes = 0;

const AHEAD_MAX = 64 << 20;

/**
 * A raw installed file that is not in the preload bundle, asked for with the files after it in its
 * directory: a dev server's first pre-bundle reads a package's files one after another (esbuild read
 * lucide-react's 1,550 icons and their source maps, ~2 ms a request, 7 s of a cold run). Over the
 * file channel only (the host's answer is then a bundle, status 207); null to ask over HTTP.
 */
function readAhead(url: string, rel: string): { status: number; body: Uint8Array } | null {
  const at = rel.lastIndexOf('/');
  const dir = rel.slice(0, at);
  const name = rel.slice(at + 1);
  const ranges = covered.get(dir) ?? [];
  if (aheadBytes >= AHEAD_MAX || ranges.some(([first, last]) => first <= name && name <= last)) return viaChannel(url);
  const until = ranges.find(([first]) => first > name)?.[0];
  const res = viaChannel(`${url}?ahead=1${until === undefined ? '' : `&until=${encodeURIComponent(until)}`}`);
  if (!res || res.status !== 207) return res;
  const files = bundleFiles(res.body);
  for (const [path, bytes, mode] of files.slice(1)) keepAhead(`${mode}/${path}`, bytes);
  const last = files[files.length - 1][0];
  covered.set(dir, [...ranges, [name, last.slice(last.lastIndexOf('/') + 1)] as [string, string]].sort((a, b) => (a[0] < b[0] ? -1 : 1)));
  return { status: 200, body: files[0][1] };
}

/**
 * A transformed installed file, with the modules it requires that the host has transformed already
 * (an install never run: see pushAhead in src/adapters/node/index.ts). Over the file channel only;
 * null to ask over HTTP.
 */
function withPushed(url: string): { status: number; body: Uint8Array } | null {
  if (aheadBytes >= AHEAD_MAX) return viaChannel(url);
  const res = viaChannel(`${url}?ahead=1`);
  if (!res || res.status !== 207) return res;
  const files = bundleFiles(res.body);
  for (const [path, bytes, mode] of files.slice(1)) keepAhead(`${mode}/${path}`, bytes);
  return { status: 200, body: files[0][1] };
}

function keepAhead(key: string, bytes: Uint8Array): void {
  if (ahead.has(key)) return;
  ahead.set(key, bytes);
  aheadBytes += bytes.length;
}

/**
 * A file the host sent ahead, or null. Its use is told to the host, which records it as loaded (as if
 * it had been asked for), so the install's later runs preload it; files never read are not recorded.
 */
function sentAhead(key: string, url: string): Uint8Array | null {
  const bytes = ahead.get(key);
  if (!bytes) return null;
  ahead.delete(key);
  aheadBytes -= bytes.length;
  channel?.post({ note: `${url}?used=1` });
  return bytes;
}

export let compilesLoaded = false;

export function loadCompiles(into: Map<string, string>, asyncModules: boolean): void {
  compilesLoaded = true;
  if (!compileCache?.bundle) return;
  try {
    const res = requestSync(compileCache.bundle, true);
    if (res.status !== 200) return;
    const bytes = res.body as Uint8Array;
    const decoder = new TextDecoder();
    const { header, body } = bundleHeader<[string, number, string, number, number]>(bytes);
    let at = body;
    for (const [kind, async, path, codeLength, outLength] of header) {
      // The same key as hostCompile's; compiled as an async module or not, as this runtime would ask.
      if (!!async === (asyncModules && kind !== 'cjs')) into.set(`${kind}:${path}\0${decoder.decode(bytes.subarray(at, at + codeLength))}`, decoder.decode(bytes.subarray(at + codeLength, at + codeLength + outLength)));
      at += codeLength + outLength;
    }
  } catch {
    // compiled by the host, one by one
  }
}

export function requestSync(url: string, binary: boolean): { status: number; body: Uint8Array | string } {
  const fast = url.startsWith(`${base}/nm/`) ? viaChannel(url) : null;
  if (fast) return { status: fast.status, body: binary ? fast.body : new TextDecoder().decode(fast.body) };
  return httpSync(url, binary);
}

function httpSync(url: string, binary: boolean): { status: number; body: Uint8Array | string } {
  const xhr = new XMLHttpRequest();
  xhr.open('GET', url, false);
  if (binary) xhr.responseType = 'arraybuffer';
  const t0 = performance.now();
  xhr.send();
  traceTransfer({ hop: 'host→runtime sync xhr', what: url, bytes: binary ? ((xhr.response as ArrayBuffer | null)?.byteLength ?? 0) : xhr.responseText.length, encoding: binary ? 'binary' : 'text', ms: performance.now() - t0 });
  return { status: xhr.status, body: binary ? new Uint8Array(xhr.response as ArrayBuffer) : xhr.responseText };
}

/**
 * SHA-256 of code, computed on a helper thread while this one waits: WebCrypto's digest is
 * asynchronous only, and natively ~5x faster than in JavaScript (next dev's 8 MB vendor chunk: ~50
 * ms, ~240 ms in a JavaScript loop). The helper starts with the runtime; until it has (or if it ever
 * fails to answer), there is no digest.
 */
const NativeWorker = globalThis.Worker;

const workerHref = globalThis.location?.href;

const nativeWorkerPost = NativeWorker?.prototype.postMessage;

const DIGEST_HELPER = `let socket = null, ids = 0, notes = [], noteBase = null, closed = false;
const asked = new Map();
// A note the socket cannot take (it closed, or never opened) goes over HTTP: the host takes the same
// URLs there (adapters/node/index.ts), and what a run read is its install's next bundle.
const noteOverHttp = (note) => void fetch(new URL(note, noteBase)).catch(() => {});
const settle = (shared, status, body) => {
  const state = new Int32Array(shared, 0, 3);
  if (body) new Uint8Array(shared, ${CHANNEL_MAILBOX_HEADER}).set(body);
  Atomics.store(state, 1, body ? body.length : 0);
  Atomics.store(state, 2, status);
  Atomics.store(state, 0, 1);
  Atomics.notify(state, 0);
};
// Called once per helper, and again by itself for a socket that closed before it opened (a
// connection that failed, or a handshake the host did not answer): tried at most 4 times, its notes
// waiting meanwhile, and the runtime's requests over HTTP (ready stays 0).
function open(url, ready, tries = 1) {
  noteBase ??= url.replace(/^ws/, 'http');
  let opened = false;
  socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  socket.onopen = () => {
    opened = true;
    Atomics.store(ready, 0, 1);
    Atomics.notify(ready, 0);
    for (const note of notes) socket.send('0 ' + note);
    notes = [];
  };
  socket.onmessage = ({ data }) => {
    const head = new DataView(data, 0, ${ANSWER_HEADER});
    const shared = asked.get(head.getUint32(0, true));
    if (!shared) return;
    asked.delete(head.getUint32(0, true));
    if (shared instanceof MessagePort) return shared.postMessage({ status: head.getUint32(4, true), body: new Uint8Array(data, ${ANSWER_HEADER}) });
    settle(shared, head.getUint32(4, true), new Uint8Array(data, ${ANSWER_HEADER}));
  };
  socket.onclose = () => {
    if (!opened && tries < 4) return void setTimeout(() => open(url, ready, tries + 1), 100 * 2 ** tries);
    closed = true;
    for (const note of notes) noteOverHttp(note);
    notes = [];
    Atomics.store(ready, 0, 2);
    Atomics.notify(ready, 0);
    for (const shared of asked.values()) shared instanceof MessagePort ? shared.postMessage({ status: 0 }) : settle(shared, 0, null);
    asked.clear();
  };
}
// Synchronous child processes' runtimes (sync-child.ts).
${SPAWN_HELPER}
// from: the runtime a message came from ('root': the main runtime; null: a file channel port).
const handle = async ({ data }, from = 'root') => {
  if (spawnerMessage(data, from)) return;
  if (data.channel) return open(data.channel, new Int32Array(data.ready));
  if (data.port) return void (data.port.onmessage = (e) => handle(e, null));
  // A note sent before the socket opens waits for it (what a run read first is what its next run needs
  // most); one the socket will not take goes over HTTP.
  if (data.note) {
    if (socket && socket.readyState === 1) return void socket.send('0 ' + data.note);
    if (closed || notes.length >= 256) return void (noteBase && noteOverHttp(data.note));
    if (socket) notes.push(data.note);
    return;
  }
  if (data.get) {
    if (!socket || socket.readyState !== 1) return settle(data.shared, 0, null);
    const id = ++ids;
    asked.set(id, data.shared);
    return socket.send(id + ' ' + data.get);
  }
  // A POST (a binary frame: id, the path's length, the path, the body), answered on the port given,
  // or in the mailbox given (a synchronous one, postSync).
  if (data.post) {
    if (!socket || socket.readyState !== 1) return data.reply ? data.reply.postMessage({ status: 0 }) : settle(data.shared, 0, null);
    const id = ++ids;
    asked.set(id, data.reply ?? data.shared);
    const path = new TextEncoder().encode(data.post);
    const frame = new Uint8Array(${POST_HEADER} + path.length + data.body.length);
    new DataView(frame.buffer).setUint32(0, id, true);
    new DataView(frame.buffer).setUint32(4, path.length, true);
    frame.set(path, ${POST_HEADER});
    frame.set(data.body, ${POST_HEADER} + path.length);
    return socket.send(frame);
  }
  const state = new Int32Array(data.shared, 0, 2);
  if (data.hello) return Atomics.store(state, 1, 1);
  if (data.fetch) {
    // Unless the runtime took the file itself first (3); 4 while downloading (see downloadedOnSide).
    if (Atomics.compareExchange(state, 0, 0, 4) !== 0) return data.compiled?.postMessage(null);
    // A WebAssembly binary is compiled once downloaded (compiled as it downloaded, it took longer), and
    // the module goes to the runtime on its port (see compileOnSide): null if it does not compile.
    let compiling = null;
    try {
      const res = await fetch(data.fetch);
      const body = new Uint8Array(await res.arrayBuffer());
      if (data.compiled && res.ok) compiling = WebAssembly.compile(body).catch(() => null);
      if (!res.ok || body.length + 8 > data.shared.byteLength) throw new Error(String(res.status));
      new Uint8Array(data.shared, 8).set(body);
      Atomics.store(state, 1, body.length);
      Atomics.store(state, 0, 1);
    } catch {
      Atomics.store(state, 0, 2);
    }
    Atomics.notify(state, 0);
    if (data.compiled) data.compiled.postMessage(compiling ? await compiling : null);
    return;
  }
  try {
    new Uint8Array(data.shared, 8, 32).set(new Uint8Array(await crypto.subtle.digest('SHA-256', data.bytes)));
    Atomics.store(state, 0, 1);
  } catch {
    Atomics.store(state, 0, 2);
  }
  Atomics.notify(state, 0);
};
onmessage = handle;`;

/** The helper and its shared memory: the answer's state (0 waiting, 1 written, 2 failed), 1 once it runs, the digest. */
let digester: { worker: Worker; shared: SharedArrayBuffer; state: Int32Array } | null = null;

/**
 * The helper started before the init message, while the runtime waits idle for it (the page's
 * 'prepare' message): a new worker gets its parent's messages only once the parent has run a task
 * after the worker's script ran, and from its init the runtime runs its program in one long task.
 * Started at init, the helper was often not running when the program first read a file downloaded
 * on the side: the read made a synchronous request of its own (rolldown's 11 MB WebAssembly, 70-120
 * ms) while the helper downloaded the same file again.
 */
let preparedHelper: { worker: Worker; shared: SharedArrayBuffer } | null = null;

function newHelper(delay = 0): { worker: Worker; shared: SharedArrayBuffer } {
  const spin = delay > 0 ? `for (const until = performance.now() + ${Number(delay)}; performance.now() < until; );\n` : '';
  const worker = new NativeWorker(URL.createObjectURL(new Blob([spin + DIGEST_HELPER], { type: 'text/javascript' })));
  const shared = new SharedArrayBuffer(40);
  nativeWorkerPost.call(worker, { hello: true, shared });
  return { worker, shared };
}

/** `delay`, for tests: ms the helper spins before it handles a message (see the 'prepare' message). */
export function prepareDigester(delay?: number): void {
  if (preparedHelper || digester) return;
  try {
    preparedHelper = newHelper(delay);
  } catch {
    preparedHelper = null;
  }
}

/** A helper prepared for a runtime that turned out not to need one (a thread). */
export function dropPreparedDigester(): void {
  preparedHelper?.worker.terminate();
  preparedHelper = null;
}

/** The helper (`files`: the digester and file channel too), or none. A main runtime always has one: it starts synchronous child processes. */
export function startDigester(files = true): void {
  try {
    const { worker, shared } = preparedHelper ?? newHelper();
    preparedHelper = null;
    const state = new Int32Array(shared, 0, 2);
    // A child process's own helper (an install's files) is not up yet: it asks the main runtime's (useSpawner).
    if (!spawner) {
      spawner = { post: (m, t = []) => nativeWorkerPost.call(worker, m, { transfer: t }), up: () => Atomics.load(state, 1) === 1 };
      spawner.post({ runtime: new URL(`${base}/node-worker.js`, workerHref).href });
    }
    if (!files) return;
    digester = { worker, shared, state };
    openChannel(worker);
  } catch {
    digester = null;
  }
}

/**
 * Where this runtime asks for a synchronous child process's worker: the main runtime's helper,
 * directly or through a port of its own (threads and child processes, shareSpawner). `up`: the
 * helper gets this thread's messages now (it has had the first: see preparedHelper); one that does
 * not yet would not get them until this thread runs a task again, and the request would never be
 * answered.
 */
let spawner: { post(message: unknown, transfer?: Transferable[]): void; up(): boolean } | null = null;

let ports = 0;
// randomUUID needs a secure context (the host's origins are); getRandomValues does not.
const portPrefix = typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) => n.toString(36)).join('');

/**
 * A port to the helper for a thread or child process this runtime starts, and its tag (null without
 * a helper): the runtime's node in the helper's tree of runtimes (SPAWN_HELPER in sync-child.ts).
 */
export function shareSpawner(): { port: MessagePort; owner: string } | null {
  const s = spawner;
  if (!s) return null;
  const pair = new NativeMessageChannel();
  const owner = `${portPrefix}-${++ports}`;
  s.post({ spawnerPort: pair.port2, owner }, [pair.port2]);
  return { port: pair.port1, owner };
}

/** A runtime this one started has ended: the helper ends the synchronous children under it. */
export function releaseSpawner(owner: string): void {
  spawner?.post({ end: owner });
}

/** The helper has started, but does not get this thread's messages yet (see spawner). */
export const helperStarting = (): boolean => !!spawner && !spawner.up();

export function useSpawner(given: { port: MessagePort }): void {
  // The parent started the helper before this runtime: if it is not up yet, it will be by the time
  // the parent (which is not blocked on this one) runs its next task.
  spawner = { post: (m, t = []) => nativePostMessage.call(given.port, m, t), up: () => true };
}

/**
 * Has the helper start a runtime for a synchronous child process (`init`, whose spawner port names
 * it, with `sync` the child's channel and `transfer` its ports). Null when there is no helper, or it
 * does not get this thread's messages yet. kill() ends the child and the runtimes under it.
 */
export function spawnSyncRuntime(init: { spawner?: { owner: string } | null }, sync: SharedArrayBuffer, transfer: Transferable[]): { kill(): void } | null {
  const s = spawner;
  const owner = init.spawner?.owner;
  if (!owner) return null;
  if (!s?.up()) {
    s?.post({ end: owner });
    return null;
  }
  s.post({ spawn: owner, init, sync, transfer }, transfer);
  return { kill: () => s.post({ end: owner }) };
}

/**
 * Installed files over a WebSocket to the host (src/orchestrator/host-socket.ts), which the helper
 * holds: a synchronous XMLHttpRequest costs ~5-7 ms, mostly Playwright's interception of every
 * request (a round trip to Playwright each); a WebSocket message is not intercepted, ~0.5 ms. The
 * runtime waits on its mailbox (state, body length, status, then the body) while the helper asks.
 * Until the socket is open, or if it closes, or for a body over 1 MB (status 0), requests are HTTP.
 * Threads and child processes ask their parent's helper, through a port of their own (shareChannel).
 */
let channel: { post(message: unknown, transfer?: Transferable[]): void; ready: SharedArrayBuffer; mailbox: SharedArrayBuffer | null } | null = null;

function openChannel(worker: Worker): void {
  if (channel || !globalThis.location || typeof WebSocket === 'undefined') return;
  const ready = new SharedArrayBuffer(4);
  channel = { post: (m, t = []) => nativeWorkerPost.call(worker, m, { transfer: t }), ready, mailbox: null };
  const url = new URL(`${base}/${FILE_CHANNEL_NAME}`, workerHref);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  nativeWorkerPost.call(worker, { channel: url.href, ready });
}

/** A port to this runtime's file channel for a thread or child process it starts (the helper answers it directly). */
export function shareChannel(): { port: MessagePort; ready: SharedArrayBuffer } | null {
  const c = channel;
  if (!c) return null;
  const pair = new NativeMessageChannel();
  c.post({ port: pair.port2 }, [pair.port2]);
  return { port: pair.port1, ready: c.ready };
}

export function useChannel(given: { port: MessagePort; ready: SharedArrayBuffer }): void {
  channel = { post: (m, t = []) => nativePostMessage.call(given.port, m, t), ready: given.ready, mailbox: null };
}

/**
 * A POST over the channel, answered asynchronously: the status and body, or null (no channel, or
 * status 0: a path or body the channel does not take) to use HTTP.
 */
export function postViaChannel(url: string, body: Uint8Array): Promise<{ status: number; body: Uint8Array } | null> | null {
  const c = channel;
  if (!c || Atomics.load(new Int32Array(c.ready), 0) !== 1) return null;
  const pair = new NativeMessageChannel();
  const answer = new Promise<{ status: number; body: Uint8Array } | null>((resolve) => {
    pair.port1.onmessage = ({ data }: MessageEvent<{ status: number; body?: Uint8Array }>) => {
      pair.port1.close();
      resolve(data.status && data.body ? { status: data.status, body: data.body } : null);
    };
  });
  c.post({ post: url, body, reply: pair.port2 }, [pair.port2]);
  return answer;
}

/** A GET over the channel: the status and a copy of the body (decoders do not read shared memory), or null to use HTTP. */
function viaChannel(url: string): { status: number; body: Uint8Array } | null {
  const c = channel;
  if (!c || Atomics.load(new Int32Array(c.ready), 0) !== 1) return null;
  c.mailbox ??= new SharedArrayBuffer(MAILBOX_BYTES);
  const state = new Int32Array(c.mailbox, 0, 3);
  Atomics.store(state, 0, 0);
  c.post({ get: url, shared: c.mailbox });
  // A helper that does not answer is not asked again (its late answer would land in the mailbox).
  if (Atomics.wait(state, 0, 0, 120_000) === 'timed-out') {
    channel = null;
    return null;
  }
  const status = Atomics.load(state, 2);
  return status ? { status, body: new Uint8Array(c.mailbox, CHANNEL_MAILBOX_HEADER, Atomics.load(state, 1)).slice() } : null;
}

/**
 * A POST over the channel that this thread waits for, as viaChannel's GETs: the status and a copy of
 * the body, or null (no channel, or status 0: a path, body or answer the channel does not take) to
 * use HTTP. The runtime's compiles: a synchronous XMLHttpRequest each was ~7-10 ms in a cold run.
 */
export function postSync(url: string, body: Uint8Array): { status: number; body: Uint8Array } | null {
  const c = channel;
  if (!c || Atomics.load(new Int32Array(c.ready), 0) !== 1) return null;
  c.mailbox ??= new SharedArrayBuffer(MAILBOX_BYTES);
  const state = new Int32Array(c.mailbox, 0, 3);
  Atomics.store(state, 0, 0);
  c.post({ post: url, body, shared: c.mailbox }, [body.buffer]);
  if (Atomics.wait(state, 0, 0, 120_000) === 'timed-out') {
    channel = null;
    return null;
  }
  const status = Atomics.load(state, 2);
  return status ? { status, body: new Uint8Array(c.mailbox, CHANNEL_MAILBOX_HEADER, Atomics.load(state, 1)).slice() } : null;
}

/** The hex SHA-256 of text's UTF-8, or null when the helper is not there to compute it. */
export function digestOf(text: string): string | null {
  const d = digester;
  if (!d || Atomics.load(d.state, 1) !== 1) return null;
  try {
    // The bytes move to the helper (WebCrypto does not read shared memory).
    const bytes = new TextEncoder().encode(text);
    Atomics.store(d.state, 0, 0);
    nativeWorkerPost.call(d.worker, { shared: d.shared, bytes: bytes.buffer }, { transfer: [bytes.buffer] });
    // A helper that does not answer is not asked again (its late answer would land in reused memory).
    if (Atomics.wait(d.state, 0, 0, 5000) === 'timed-out' || Atomics.load(d.state, 0) !== 1) throw new Error('no digest');
  } catch {
    digester = null;
    return null;
  }
  return hexOf(d.shared);
}

function hexOf(shared: SharedArrayBuffer): string {
  let hex = '';
  for (const b of new Uint8Array(shared, 8, 32)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * Digests of large files the program writes (next dev's chunks, required soon after), computed by
 * the helper as they are written, for when the file is compiled as CommonJS: the runtime does not
 * wait for them then. A digest is of the file's bytes, which are the code's UTF-8 unless they are
 * not valid UTF-8 (no compile has that digest then) or start with a byte order mark (skipped).
 */
const written = new Map<string, { data: Uint8Array; shared: SharedArrayBuffer }>();

const toDigest = new Set<string>();

const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);

export function digestWhenWritten(path: string): void {
  if (!digester || path.includes('/node_modules/') || !/\.c?js$/.test(path)) return;
  if (!toDigest.size) nativeSetTimeout(digestWritten);
  toDigest.add(path);
}

const MAX_WRITTEN = 128;

function digestWritten(): void {
  const d = digester;
  for (const path of toDigest) {
    let data: Uint8Array;
    try {
      data = vfs.read(path);
    } catch {
      written.delete(path);
      continue;
    }
    if (!d || data.length < ASK_FIRST || (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf)) continue;
    const prefix = new TextEncoder().encode(`cjs\0${path}\0`);
    const bytes = new Uint8Array(prefix.length + data.length);
    bytes.set(prefix);
    bytes.set(data, prefix.length);
    const shared = new SharedArrayBuffer(40);
    written.delete(path);
    written.set(path, { data, shared });
    if (written.size > MAX_WRITTEN) written.delete(written.keys().next().value!);
    nativeWorkerPost.call(d.worker, { shared, bytes: bytes.buffer }, { transfer: [bytes.buffer] });
  }
  toDigest.clear();
}

/** The digest of a CommonJS file as written, if it has been computed and the file is unchanged. */
export function writtenDigest(path: string): string | null {
  const known = written.get(path);
  if (!known || !digester || Atomics.load(digester.state, 1) !== 1) return null;
  try {
    if (vfs.read(path) !== known.data) {
      written.delete(path);
      return null;
    }
  } catch {
    written.delete(path);
    return null;
  }
  // One the helper is still computing is waited for: asking for another would queue behind it.
  const state = new Int32Array(known.shared, 0, 1);
  if (Atomics.wait(state, 0, 0, 5000) === 'timed-out' || Atomics.load(state, 0) !== 1) return null;
  written.delete(path);
  return hexOf(known.shared);
}

/** Code this long is asked for by digest before it is sent to the host to compile. */
export const ASK_FIRST = 1 << 18;

const MAILBOX_HEADER = 8;

export function compileInPage(request: { op: 'compile'; code: string; path: string; kind: string; asyncModules: boolean } | { op: 'tla'; files: Record<string, string> }): string {
  const compiler = pageCompiler!;
  for (;;) {
    const state = new Int32Array(compiler.mailbox, 0, 2);
    Atomics.store(state, 0, 0);
    nativePostMessage.call(compiler.port, { ...request, mailbox: compiler.mailbox }, []);
    while (Atomics.load(state, 0) === 0) Atomics.wait(state, 0, 0);
    const status = Atomics.load(state, 0);
    const length = Atomics.load(state, 1);
    // Too big for the mailbox: a bigger one, and ask again (the page kept the answer).
    if (status === 3) {
      compiler.mailbox = new SharedArrayBuffer(MAILBOX_HEADER + length);
      continue;
    }
    const text = new TextDecoder().decode(new Uint8Array(compiler.mailbox, MAILBOX_HEADER, length).slice());
    if (status !== 1) throw Object.assign(new SyntaxError(text), { code: 'ERR_COMPILE' });
    return text;
  }
}

/** A port to the page's compiler for a new runtime (a thread or child process): its parent connects it. */
export function connectPageCompiler(): MessagePort | null {
  if (!pageCompiler) return null;
  const channel = new NativeMessageChannel();
  nativePostMessage.call(pageCompiler.port, { op: 'connect', port: channel.port2 }, [channel.port2]);
  return channel.port1;
}

/** An installed file (path relative to the project), or null. */
export function installedFile(rel: string): Uint8Array | null {
  if (pack) {
    const at = pack.index[rel];
    return at ? pack.bytes.slice(at[0], at[0] + at[1]) : null;
  }
  const url = `${base}/nm/${installKey}/f/${rel}`;
  // A dropped connection: a synchronous XMLHttpRequest throws (NetworkError) instead of answering status 0.
  const get = (read: () => { status: number; body: Uint8Array | string }) => {
    try {
      return read();
    } catch {
      return { status: 0, body: new Uint8Array(0) };
    }
  };
  let res = get(() => syncGet(url, true));
  // An installed file the host did not answer for (a dropped request, a busy host: status 0 or 5xx)
  // is not a missing one: asked once more over HTTP, and an error if that fails too, where taking it
  // for missing made a thread's require of an installed package fail with MODULE_NOT_FOUND.
  if (res.status !== 200 && res.status !== 404) res = get(() => httpSync(url, true));
  if (res.status === 200) return res.body as Uint8Array;
  if (res.status === 404) return null;
  throw Object.assign(new Error(`EIO: i/o error, the host did not answer for node_modules file '${rel}' (status ${res.status})`), { code: 'EIO', errno: -5 });
}
