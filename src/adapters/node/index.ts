/**
 * node runtime adapter (Node half): Sandburg's own Node.js runtime for the
 * browser (ADR 0006). Dependencies are installed on the host with npm
 * (--ignore-scripts: no package code runs outside the browser) and served
 * lazily; the app itself, Next.js included, runs in a Web Worker.
 */
import { source } from '../../sources.ts';
import { bundleNodeRuntime, bundleRuntimeLib, bundleSqlite, SPARE_SCRIPT, SQLITE_WASM } from '../../node-runtime/bundle.ts';
import { RUNTIME_LIBS, type RuntimeLib } from '../../node-runtime/libs.ts';
import { RUNTIME_MODULE, runtimeBootstrap } from '../../node-runtime/runtime-module.ts';
import { bundleBrowserCompiler, COMPILE_WORKER, ESBUILD_WASM, INSTALL_WORKER } from './compile-wasm-bundle.ts';
import { createHash } from 'node:crypto';
import { readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { frontendProxy } from './scripts.ts';
import { browserInstall, devScript, installParts, isSimple, linkedBin, pinnedNote, rootInstall, startCommand, staticInstall, workspaceInfo } from './plan.ts';
import { planOf } from './local-packages.ts';
import { UnsupportedDependencyError, unsupportedDependency } from './spec-guard.ts';
import { withGitPackages } from './git-packages.ts';
import { NODE_VERSION } from '../../node-runtime/version.ts';
import type { AdapterDescriptor, HostInstallOptions, HostRequest, HostResponse, Project } from '../../types.ts';
import { frameworkInfo, NEXT_TURBOPACK_WASI, nextTurbopack, parsePackageJson } from '../../framework.ts';
import { offlineInstall } from './npm-cli.ts';
import { compiled, compileForRuntime, projectHasTopLevelAwait, storeCompiles, warmCompiler, type CompileKind } from './compile.ts';
import { TRANSFORM_VERSION, tmpSuffix, type InstallInfo } from './install.ts';
import { NATIVE_TRANSFORM_PATH, nativeTransform } from './native-transform.ts';
import { diskCompileStore, sweepCompiles, sweepDevCaches, sweepOtherVersions } from './compile-store.ts';
import type { HostInstall } from './browser.ts';
import { VITE_SEED_DIRS, VITE_SEED_WAIT } from './vite-seed.ts';
import { warmups } from './warmup.ts';
import { extraDependencies } from './install-rules.ts';
import { installer, devCacheRoot } from './installs.ts';
import { COMPILER } from './compile-cache.ts';
import { DEV_CACHE_DIRS, devCacheKey, compileWrites, TOKEN_TTL_MS, SOURCE_BODY_MAX, issueCacheWrite, issueCompileWrite, granted, readDevCache, cacheDigests, compileCache, compileKeys, readableCaches, cacheBundle, takeCacheWrite, writeDevCache } from './dev-cache.ts';
import { markDirty, recordLoad, readList, prefetchers, preloadUrl, preloadBundle, sideFiles } from './preload.ts';
import { readAhead, pushAhead } from './read-ahead.ts';
import { nextRouter, viteSeedCache, nextSeedCache, nextCachePacks, nextOwnCacheKey, TURBOPACK_CACHE_DIR, TURBOPACK_CACHE_WAIT, TURBOPACK_UNCACHED } from './seeds.ts';
import { DISPOSE_PHASE_MS } from './cache-settle.ts';

// Compiles of code the runtime sends, kept on disk as transforms are (compile-store.ts), by the
// compiler's own sources too (a change to compile.ts is another directory, as for the per-project cache).
const compiledDir = join(installer.root, '..', 'compiled', `v${TRANSFORM_VERSION}-${COMPILER}`);
storeCompiles(diskCompileStore(compiledDir));
void sweepCompiles(compiledDir);
// What else nothing sweeps: the installed files' transforms of earlier versions, and dev caches long unused.
void sweepOtherVersions(join(installer.root, '..', 'transforms', `v${TRANSFORM_VERSION}`));
void sweepDevCaches(devCacheRoot());
const WS_SHIM = source('adapters/node/ws-shim.js');

/**
 * The digests of a stored cache's files (cacheDigests), and how many there are: kept beside the
 * cache (`<key>.json.digests`) with the size and time of the cache file they were computed from, so
 * that a run of a project whose cache has not changed does not parse it (a Next.js app's is ~36 MB
 * of JSON, ~0.1 s of the host's main thread) to hash it again. A stale or unreadable record is
 * computed again.
 */
export async function devCacheDigests(key: string, dirs: string[]): Promise<{ count: number; digests: Record<string, string> }> {
  const json = join(devCacheRoot(), `${key}.json`);
  const side = `${json}.digests`;
  const st = await stat(json).catch(() => null);
  if (!st) return { count: 0, digests: {} };
  const from = `${st.size}:${st.mtimeMs}:${dirs.join('\0')}`;
  const kept = (await readFile(side, 'utf8')
    .then((t) => JSON.parse(t) as unknown)
    .catch(() => null)) as { from?: unknown; digests?: unknown } | null;
  if (kept && kept.from === from && kept.digests && typeof kept.digests === 'object' && Object.values(kept.digests).every((d) => typeof d === 'string')) {
    const digests = kept.digests as Record<string, string>;
    return { count: Object.keys(digests).length, digests };
  }
  const digests = cacheDigests(await readDevCache(key, dirs));
  const tmp = `${side}.${tmpSuffix()}.tmp`;
  await writeFile(tmp, JSON.stringify({ from, digests }))
    .then(() => rename(tmp, side))
    .catch(() => rm(tmp, { force: true }));
  return { count: Object.keys(digests).length, digests };
}

/** Most files a report may name (the runtime sends 100 at a time). */
const READ_REPORT_MAX = 1000;

/**
 * The sandboxes whose runtimes' reads shape an install's bundles: those of the runs it was installed
 * for (hostInstall), by key, bound once the run's tab is known. Files are served by key to any
 * sandbox (ADR 0040); only these say what the install's runs read.
 */
const readers = new Map<string, Set<string>>();

/** Lets the run whose page will be in `sandbox` say what it read of install `key` (see markRead). */
export function grantReads(key: string, sandbox: Promise<string> | undefined): void {
  void sandbox?.then(
    (id) => {
      let set = readers.get(key);
      if (!set) readers.set(key, (set = new Set()));
      set.add(id);
      setTimeout(() => {
        set.delete(id);
        if (!set.size && readers.get(key) === set) readers.delete(key);
      }, TOKEN_TTL_MS).unref();
    },
    () => {},
  );
}

async function markRead(key: string, entries: string[], sandbox: string | undefined): Promise<void> {
  if (!sandbox || !readers.get(key)?.has(sandbox)) return;
  const index = await installer.index(key).catch(() => null);
  if (!index) return;
  const read = await readList(key);
  for (const entry of entries.slice(0, READ_REPORT_MAX)) {
    const mode = entry[0];
    const rel = entry.slice(2);
    if ((mode !== 'f' && mode !== 't') || entry[1] !== '/' || !(rel in index) || read.has(`${mode}:${rel}`)) continue;
    read.set(`${mode}:${rel}`, true);
    markDirty(`${key}-read`);
  }
}

/** Takes a file off install `key`'s read list until a run reads it again (see the side=1 request in serve). */
async function unmarkRead(key: string, entry: string, sandbox: string | undefined): Promise<void> {
  if (!sandbox || !readers.get(key)?.has(sandbox)) return;
  const read = await readList(key);
  // Never the last entry: an empty list would mean no run said what it read (every file loaded, see preloadEntries).
  if (read.size > 1 && read.delete(entry)) markDirty(`${key}-read`);
}

/** A file a runtime asked for: loaded (recordLoad), and read if the runtime's sandbox is one of the install's (markRead). */
async function recordRead(key: string, mode: string, rel: string, sandbox: string | undefined): Promise<void> {
  await recordLoad(key, mode, rel);
  await markRead(key, [`${mode}/${rel}`], sandbox);
}

/** The JS file behind a package binary (node_modules/.bin/<name>), from the installed packages' "bin" fields. */
async function resolveBin(installDir: string, name: string): Promise<string | null> {
  const nm = join(installDir, 'node_modules');
  const candidates = [name, ...(await readdir(nm).catch(() => [] as string[]))];
  for (const dir of candidates) {
    const pkgs = dir.startsWith('@') ? (await readdir(join(nm, dir)).catch(() => [] as string[])).map((s) => `${dir}/${s}`) : [dir];
    for (const pkgName of pkgs) {
      try {
        const pkg = parsePackageJson<{ name?: string; bin?: string | Record<string, string> }>(await readFile(join(nm, pkgName, 'package.json'), 'utf8'));
        const bin = typeof pkg.bin === 'string' ? (pkg.name?.split('/').pop() === name ? pkg.bin : null) : pkg.bin?.[name];
        if (bin) return `node_modules/${pkgName}/${bin.replace(/^\.\//, '')}`;
      } catch {
        // not a package
      }
    }
  }
  return null;
}

let runtimeText: Promise<{ text: string; digest: string }> | null = null;

/** The runtime's script and the digest it is served under (the bundle is built once per process). */
function runtimeModule(): Promise<{ text: string; digest: string }> {
  runtimeText ??= bundleNodeRuntime().then((text) => ({ text, digest: createHash('sha256').update(text).digest('hex') }));
  runtimeText.catch(() => (runtimeText = null));
  return runtimeText;
}

export async function serve(req: HostRequest): Promise<HostResponse | null> {
  // The runtime: a classic script that imports it as a module, by the digest of its text (runtime-module.ts).
  if (req.path === '/__sandburg/node-worker.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: runtimeBootstrap((await runtimeModule()).digest) };
  }
  const module = RUNTIME_MODULE.exec(req.path);
  if (module && (req.method === 'GET' || req.method === 'HEAD')) {
    const { digest, text } = await runtimeModule();
    if (module[1] !== digest) return null;
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=31536000, immutable' }, body: text };
  }
  // A spare runtime, which loads node-worker.js when it is used (threads.ts).
  if (req.path === '/__sandburg/node-spare.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: SPARE_SCRIPT };
  }
  // The polyfills a runtime loads when a program first needs them (RUNTIME_LIBS).
  const lib = /^\/__sandburg\/node-([a-z]+)\.js$/.exec(req.path);
  if (lib && Object.hasOwn(RUNTIME_LIBS, lib[1])) {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: await bundleRuntimeLib(lib[1] as RuntimeLib) };
  }
  // The page's compiler, when the page installs the packages (compile-worker.ts).
  if (req.path === '/__sandburg/compile-worker.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: await bundleBrowserCompiler(COMPILE_WORKER) };
  }
  // The page's installer, when the page installs the packages (install-worker.ts).
  if (req.path === '/__sandburg/install-worker.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: await bundleBrowserCompiler(INSTALL_WORKER) };
  }
  if (req.path === '/__sandburg/esbuild.wasm') {
    return { status: 200, headers: { 'content-type': 'application/wasm', 'cache-control': 'max-age=31536000, immutable' }, body: await readFile(ESBUILD_WASM) };
  }
  if (req.path === '/__sandburg/ws-shim.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: await readFile(WS_SHIM) };
  }
  if (req.path === '/__sandburg/sqlite3.js') {
    return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: await bundleSqlite() };
  }
  if (req.path === '/__sandburg/sqlite3.wasm') {
    return { status: 200, headers: { 'content-type': 'application/wasm', 'cache-control': 'max-age=31536000, immutable' }, body: await readFile(SQLITE_WASM) };
  }
  if (req.path === '/__sandburg/tla-scan' && req.method === 'POST') {
    const raw = (await req.body(SOURCE_BODY_MAX)).toString('utf8');
    let files: Record<string, string>;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'invalid JSON object' };
      files = parsed as Record<string, string>;
    } catch {
      return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'invalid JSON' };
    }
    return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ topLevelAwait: projectHasTopLevelAwait(files) }) };
  }
  // Code the runtime asks for by digest before it sends it (worker.ts): what was compiled before.
  const known = /^\/__sandburg\/compiled\/([0-9a-f]{64})$/.exec(req.path);
  if (known) {
    const out = compiled(known[1]);
    return out === undefined ? null : { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: out };
  }
  // esbuild's transforms, on the host's native esbuild (native-transform.ts).
  if (req.path === `/__sandburg${NATIVE_TRANSFORM_PATH}`) return nativeTransform(req);
  if (req.path === '/__sandburg/compile' && req.method === 'POST') {
    const kind = (req.query.get('kind') ?? 'cjs') as CompileKind;
    const code = (await req.body(SOURCE_BODY_MAX)).toString('utf8');
    try {
      const [path, async, key] = [req.query.get('path') ?? '/unknown.js', req.query.get('async') === '1', req.query.get('cache')];
      const out = compileForRuntime(code, path, kind, { asyncModules: async });
      if (key && granted(compileWrites, req.headers?.['x-sandburg-token'], key, req.sandbox)) void compileCache.record(key, kind, async, path, code, out);
      return { status: 200, headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: out };
    } catch (e) {
      return { status: 400, headers: { 'content-type': 'text/plain' }, body: String((e as Error).message) };
    }
  }
  // What earlier runs of a project had compiled (see compile-cache.ts).
  const compiles = /^\/__sandburg\/compile-cache\/([0-9a-f]{24})$/.exec(req.path);
  if (compiles) {
    const bundle = compileKeys.has(compiles[1]) ? await compileCache.bundle(compiles[1]) : null;
    return bundle ? { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: bundle } : null;
  }
  // The dev servers' caches of a finished run (see DEV_CACHE_DIRS): project-relative path → text.
  const bundled = /^\/__sandburg\/dev-cache\/([0-9a-f]{24})\/bundle$/.exec(req.path);
  if (bundled) {
    const bundle = await cacheBundle(bundled[1]);
    return bundle ? { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: bundle } : null;
  }
  const cache = /^\/__sandburg\/dev-cache\/([0-9a-f]{24})$/.exec(req.path);
  if (cache && req.method === 'POST') {
    const grant = takeCacheWrite(cache[1], req.headers?.['x-sandburg-token'], req.sandbox);
    const saved = !!grant && (await writeDevCache(grant, req.body, req.headers?.['content-type'] === 'application/octet-stream'));
    return saved ? { status: 200, headers: { 'content-type': 'text/plain' }, body: 'saved' } : { status: 403, headers: { 'content-type': 'text/plain' }, body: 'not a cache of this run' };
  }
  const pre = /^\/__sandburg\/preload\/([0-9a-f]{24})\/([0-9a-f]{16})$/.exec(req.path);
  if (pre) {
    const bundle = await preloadBundle(pre[1], pre[2]);
    return bundle ? { status: 200, headers: { 'content-type': 'application/octet-stream', 'cache-control': 'max-age=31536000, immutable' }, body: bundle } : null;
  }
  // The preload bundle's files a runtime read (see markRead).
  const reads = /^\/__sandburg\/nm\/([0-9a-f]{24})\/read$/.exec(req.path);
  if (reads) {
    await markRead(reads[1], (req.query.get('files') ?? '').split('\n'), req.sandbox);
    return { status: 204, headers: {}, body: '' };
  }
  const m = /^\/__sandburg\/nm\/([0-9a-f]{24})\/(f|t)\/(.+)$/.exec(req.path);
  if (m) {
    const [, key, mode, rawRel] = m;
    let rel: string;
    try {
      rel = decodeURIComponent(rawRel);
    } catch {
      return { status: 400, headers: { 'content-type': 'text/plain' }, body: 'malformed path' };
    }
    // A file the runtime read from a read-ahead answer: recorded as loaded, as if it had been asked for.
    if (req.query.get('used') === '1') {
      // A key with no install: nothing to record (and nothing remembered of it, see Installer.index).
      if (rel in (await installer.index(key).catch(() => ({})))) void recordRead(key, mode, rel, req.sandbox);
      return { status: 204, headers: {}, body: '' };
    }
    // The digest helper's download of a large file the bundle only names (downloadOnSide in
    // node-runtime/host-files.ts): not a read. A run that reads it says so (noteRead), and one that
    // does not takes it off the read list, or every run would download it (swc's 27 MB binary for
    // Turbopack's runs, which never read it).
    if (mode === 'f' && req.query.get('side') === '1') {
      const file = await installer.raw(key, rel);
      if (file) void unmarkRead(key, `f:${rel}`, req.sandbox);
      return file ? { status: 200, headers: { 'content-type': file.type, 'cache-control': 'max-age=31536000, immutable' }, body: file.body } : null;
    }
    const file = mode === 't' ? await installer.file(key, rel) : await installer.raw(key, rel);
    if (file && mode === 'f' && req.query.get('ahead') === '1') {
      const body = await readAhead(key, rel, file.body, req.query.get('until'));
      if (body) {
        void recordRead(key, mode, rel, req.sandbox);
        return { status: 207, headers: { 'content-type': 'application/octet-stream' }, body };
      }
    }
    if (file && mode === 't' && req.channel && req.query.get('ahead') === '1') {
      const prefetcher = await prefetchers.get(key);
      const body = prefetcher ? pushAhead(key, rel, file.body, prefetcher, req.channel) : null;
      if (body) {
        void recordRead(key, mode, rel, req.sandbox);
        void prefetcher!.loaded(rel, file.body.toString('utf8'));
        return { status: 207, headers: { 'content-type': 'application/octet-stream' }, body };
      }
    }
    if (file) void recordRead(key, mode, rel, req.sandbox);
    if (file && mode === 't') void prefetchers.get(key)?.then((p) => p.loaded(rel, file.body.toString('utf8')));
    return file ? { status: 200, headers: { 'content-type': file.type, 'cache-control': 'max-age=31536000, immutable' }, body: file.body } : null;
  }
  return null;
}

/** The host's half of an install (AdapterDescriptor.hostInstall): npm's, the WebAssembly builds, how the app starts. */
async function hostInstall(project: Project, log: (line: string) => void, options?: HostInstallOptions): Promise<HostInstall> {
  // A static site: no packages, a file server (see browser.ts).
  if (project.framework === 'static') return staticInstall();
  // Workspaces and file:/link: packages are linked, their registry dependencies installed with the
  // root's; a pnpm-lock.yaml or yarn.lock pins versions (local-packages.ts, ADR 0064).
  const plan = planOf(project);
  // Git dependencies are fetched before (sources, git-packages.ts): one still pending was never fetched.
  if (plan.git.length) throw unsupportedDependency(plan.git[0].name, plan.git[0].spec, 'its files were not fetched (AdapterDescriptor.sources)');
  const pinned = pinnedNote(plan);
  if (pinned) log(pinned);
  if (options?.installIn === 'browser') return browserInstall(project);
  // The runtime's bundle, which the page asks for as soon as the install is done, is built while npm runs.
  void bundleNodeRuntime().catch(() => {});
  for (const name of Object.keys(RUNTIME_LIBS) as RuntimeLib[]) void bundleRuntimeLib(name).catch(() => {});
  const root = rootInstall(project, plan);
  // A local package's dependencies in other versions than the root's, and client/, server/ …:
  // packages of their own that the dev script starts (or that the app imports from), in their own
  // node_modules. Each is an install of its own (its key, its directory), so they run together (the
  // installer shares what they have in common); all settle before a failure is reported. Their log
  // lines, which interleave, name their directory.
  const others = installParts(project, plan);
  const installs = await Promise.allSettled([installer.install(root, extraDependencies(root), log), ...others.parts.map((p) => installer.install(p.install, {}, (line) => log(`${p.dir}/: ${line}`)))]);
  const failed = installs.find((i) => i.status === 'rejected');
  if (failed) throw failed.reason;
  const [info, ...rest] = installs.map((i) => (i as PromiseFulfilledResult<InstallInfo>).value);
  const parts = [{ dir: '', key: info.key }, ...others.parts.map((p, i) => ({ dir: p.dir, key: rest[i].key }))];
  const key = parts.length > 1 ? installer.combine(parts) : info.key;
  let start: HostInstall['start'] = null;
  if (project.framework !== 'next') {
    const cmd = startCommand(project);
    const script = devScript(project);
    if (cmd && (!script || isSimple(project, script))) {
      // A linked package's binary (a workspace's, a git package's) first: it is the project's own dependency.
      const main = cmd.bin ? (linkedBin(project, plan, cmd.bin) ?? (await resolveBin(info.dir, cmd.bin))) : cmd.file;
      // The app's fault, as in the page (browser.ts): classified by its code.
      if (!main) throw Object.assign(new Error(`the dev script runs "${cmd.bin}", which no installed package provides`), { code: 'APP' });
      start = { main, argv: cmd.argv, command: cmd.command, tsRunner: cmd.tsRunner, ...(cmd.env ? { env: cmd.env } : {}), ...(cmd.execArgv ? { execArgv: cmd.execArgv } : {}) };
    } else if (script) {
      start = { shell: script, command: script, tsRunner: false };
    }
  }
  const proxy = project.framework === 'next' ? [] : frontendProxy(project.files);
  const cacheKey = devCacheKey(project, key);
  const turbopack = project.framework === 'next' && nextTurbopack(project.packageJson, await installer.index(info.key).catch(() => ({})));
  // Not with a build whose persistent cache is off (an older one the app lists itself, in dependencies
  // or devDependencies; the install adds the newest): the run would wait for a cache it never writes.
  // The build that runs is the app's own, else the one inside next: its version as installed.
  const runs = turbopack ? await turbopackBuildVersion(info.dir) : null;
  const turbopackCache = turbopack && !(runs && TURBOPACK_UNCACHED.includes(runs));
  const cacheDirs = [...parts.flatMap((p) => DEV_CACHE_DIRS.map((d) => (p.dir ? `${p.dir}/${d}` : d))), ...(turbopackCache ? [TURBOPACK_CACHE_DIR] : [])];
  const compiles = {
    key: cacheKey,
    bundle: (await compileCache.has(cacheKey)) ? `/__sandburg/compile-cache/${cacheKey}` : null,
    token: issueCompileWrite(cacheKey, options?.sandbox),
  };
  let filesBundle: string | null = null;
  // The run's write of a cache: one, under one key, from its own sandbox.
  const write = (key: string, dirs: string[]) => issueCacheWrite(key, dirs, options?.sandbox);
  // The app's own cache from an earlier run: how many files, and their digests (devCacheDigests).
  const own = await devCacheDigests(cacheKey, cacheDirs);
  let devCache: NonNullable<HostInstall['devCache']> = { key: cacheKey, dirs: cacheDirs, files: {} };
  let keep: NonNullable<HostInstall['devCache']>['keep'];
  // Not for an app on Turbopack (nextTurbopack): the seed is a webpack cache, and its run
  // would compete with the app for the CPU.
  if (project.framework === 'next' && !turbopack) {
    const seed = await nextSeedCache(info.resolved, nextRouter(project), options, log);
    if (seed && options?.seed) {
      // The seed run keeps its webpack cache under the shared key.
      devCache = { key: seed.key, dirs: seed.dirs, files: {}, token: write(seed.key, seed.dirs), waitFor: nextCachePacks(seed.dirs) };
    } else if (seed?.ready) {
      // The app starts from the webpack cache an earlier run of its own kept, if one did (the seed
      // was for another cache version: its next.config), else from the seed. If that cache is not
      // for the app's cache version, webpack keeps this run's, which the page stores under `keep`.
      const ownKey = nextOwnCacheKey(cacheKey);
      const from = (await stat(join(devCacheRoot(), `${ownKey}.json`)).then(() => true, () => false)) ? ownKey : seed.key;
      readableCaches.set(from, seed.dirs);
      filesBundle = `/__sandburg/dev-cache/${from}/bundle`;
      keep = { key: ownKey, dirs: seed.dirs, waitFor: nextCachePacks(seed.dirs), token: write(ownKey, seed.dirs), flag: `${posix.dirname(seed.dirs[0])}/sandburg` };
    }
  }
  // A Vite app without a cache of its own starts from the seed for its packages and config.
  if (project.framework === 'vite' && parts.length === 1 && (options?.seed || !own.count)) {
    const seed = await viteSeedCache(project, info.key, options, log);
    if (seed && options?.seed) {
      devCache = { key: seed.key, dirs: VITE_SEED_DIRS, files: {}, token: write(seed.key, VITE_SEED_DIRS), waitFor: VITE_SEED_WAIT };
    } else if (seed?.ready) {
      readableCaches.set(seed.key, VITE_SEED_DIRS);
      filesBundle = `/__sandburg/dev-cache/${seed.key}/bundle`;
    }
  }
  // The app's own cache from an earlier run, as a bundle the runtime fetches: megabytes of base64 in
  // the install data took ~0.6 s to reach the runtime (SvelteKit's is 8 MB, the Angular CLI's 5 MB).
  // The page compares what the run leaves with the digests to tell whether to store it again.
  if (!filesBundle && devCache.key === cacheKey && own.count) {
    readableCaches.set(cacheKey, cacheDirs);
    filesBundle = `/__sandburg/dev-cache/${cacheKey}/bundle`;
    devCache = { ...devCache, digests: own.digests };
  } else if (devCache.key === cacheKey && own.count) {
    // Beside a seed's bundle, the app's own cache goes in the install data, as it did.
    devCache = { ...devCache, files: await readDevCache(cacheKey, cacheDirs) };
  }
  if (devCache.key === cacheKey) devCache.token = write(cacheKey, cacheDirs);
  // Turbopack writes its cache once it is idle for a moment (2 s), or as it stops: the run waits for a
  // committed one. A run without a cache of its own stops it (devCache.stop), which stores it at once;
  // one that started from its cache does not: stopping stores a new snapshot each time (and it is
  // sent again), where the run's idle moments store what it compiled anew.
  if (turbopackCache) devCache = { ...devCache, waitFor: TURBOPACK_CACHE_WAIT, ...(own.count ? {} : { stop: true }) };
  if (keep) devCache.keep = keep;
  grantReads(key, options?.sandbox);
  // The program's entry, from which a never-run install's prefetch starts (see preloadUrl).
  const entry = start && 'main' in start ? { main: start.main } : project.framework === 'next' ? { require: 'next' } : {};
  const preload = await preloadUrl(key, entry);
  return {
    key,
    index: await installer.index(key),
    resolved: info.resolved,
    lockfile: info.lockfile || plan.pinned !== null,
    start,
    proxy,
    devCache,
    filesBundle,
    compileCache: compiles,
    preload,
    sideFiles: preload ? await sideFiles(key, preload) : [],
    ...workspaceInfo({ ...plan, links: others.links }),
  };
}

export const node: AdapterDescriptor = {
  name: 'node',
  version: NODE_VERSION,
  browserEntry: source('adapters/node/browser.ts'),
  assets: { '/__sw__.js': source('adapters/node/sw.js') },
  // The app's own server-side fetches (e.g. next/font/google) go through the gateway.
  // The npm registry: dev servers check it for newer versions of themselves (next dev does, on every start).
  egress: ['https://fonts.googleapis.com', 'https://fonts.gstatic.com', 'https://registry.npmjs.org'],
  // WebAssembly threads (rolldown and other Rust tools' WASI builds) need shared memory.
  crossOriginIsolation: 'credentialless',
  // A cold npm install of a Next.js app and its first webpack compile take a while.
  // expect: routes compile on first request (next dev), which is slower in the browser.
  // dispose: a seed run waits for webpack to store its cache (see nextSeedCache).
  timeouts: { install: 600_000, start: 180_000, ready: 240_000, check: 60_000, expect: 20_000, dispose: DISPOSE_PHASE_MS },
  probe(project: Project) {
    // A dependency neither install can give it (git, a URL, a directory outside the project) is said
    // here, before anything is installed. A local package that is not there is the install's to report.
    // The client/ and server/ packages installed as projects of their own too.
    if (project.framework !== 'static') {
      try {
        installParts(project, planOf(project));
      } catch (e) {
        if (e instanceof UnsupportedDependencyError) return { verdict: 'unsupported', reason: e.message };
      }
    }
    const unsupported = frameworkInfo(project.framework)?.node?.unsupported?.(project.files, project.app);
    if (unsupported) return { verdict: 'unsupported', reason: unsupported };
    if (project.framework === 'next' || project.framework === 'static') return { verdict: 'supported' };
    if (startCommand(project) || devScript(project)) return { verdict: 'supported' };
    const scripts = project.packageJson?.scripts ?? {};
    return { verdict: 'unsupported', reason: `no way to start this project in the node runtime (dev/start script: "${scripts.dev ?? scripts.start ?? ''}")` };
  },
  async sources(project, options) {
    // A project without git dependencies is itself (planOf only reads its files). Async: a plan that
    // fails rejects, for the install phase to report.
    if (project.framework === 'static' || !planOf(project).git.length) return project;
    return withGitPackages(project, options);
  },
  hostInstall(project, log, options): Promise<HostInstall> {
    return offlineInstall.run(options?.offline === true, () => hostInstall(project, log, options));
  },
  serve,
  warmups,
  isWarm: async (project) => {
    if (project.framework === 'static') return true;
    let root: Project;
    let parts: { dir: string; install: Project }[];
    try {
      const plan = planOf(project);
      root = rootInstall(project, plan);
      parts = installParts(project, plan).parts;
    } catch {
      return false; // the install reports it
    }
    if (!(await installer.installed(root, extraDependencies(root)))) return false;
    for (const { install } of parts) if (!(await installer.installed(install, {}))) return false;
    return true;
  },
  prepare: () => {
    installer.prepare();
    warmCompiler();
  },
};

/** The installed version of the Turbopack build an install runs (the app's own first, as Next.js resolves it), or null. */
async function turbopackBuildVersion(dir: string): Promise<string | null> {
  for (const at of [`node_modules/${NEXT_TURBOPACK_WASI}`, `node_modules/next/node_modules/${NEXT_TURBOPACK_WASI}`]) {
    try {
      const { version } = parsePackageJson<{ version?: unknown }>(await readFile(join(dir, at, 'package.json'), 'utf8'));
      if (typeof version === 'string') return version;
    } catch {
      // not there
    }
  }
  return null;
}
