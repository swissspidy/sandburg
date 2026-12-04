/**
 * What Sandburg knows of each framework, by the name detection gives a project (`Framework`,
 * types.ts): one entry each, so that adding a framework is an entry here, its name in the
 * `Framework` union and in result-schema.json's enum (test/unit/frameworks.test.ts checks both
 * against this table). No Node.js imports: the host, the page, the runtime and the demo site's
 * generator page import it.
 *
 * What a framework needs of its packages is filed by package, not here, since other frameworks
 * share the packages: source patches and WebAssembly builds (adapters/node/install-rules.ts),
 * deferred imports (adapters/node/deferred-imports.ts). docs/architecture.md lists the rest.
 */
import type { FileContent, FileTree, Framework, PackageJson } from './types.ts';

export interface FrameworkInfo {
  /** Its name, as people write it. */
  title: string;
  /** Whether a project uses it, from its dependencies and file paths. Tried in the table's order: the first match wins. */
  detect(deps: Record<string, string>, paths: string[], files: FileTree, pkg: PackageJson | null): boolean;
  /**
   * Directories at a project's root (or a package's) that it builds into or caches in: a thread's
   * snapshot of the project leaves them out, and they change while the app runs (node-runtime/threads.ts).
   */
  buildDirs?: string[];
  /** Its caches in node_modules (node_modules/<dir>): writes there are not the install changing (threads.ts). */
  nodeModulesCaches?: string[];
  /** Its dev server's dependency caches (project-relative), kept between runs of the same project (adapters/node/dev-cache.ts). */
  devCaches?: string[];
  /** Switches that turn off its telemetry and prompts: set for every program a run starts (adapters/node/scripts.ts' DEV_ENV). */
  quietEnv?: Record<string, string>;
  /** How the node runtime starts its dev server (adapters/node/browser.ts). */
  node?: {
    /** The runtime starts its spare runtimes for threads as the run mounts: its dev server starts threads. */
    sparesAtMount?: boolean;
    /** Its dev server's environment, for the project's package.json and its installed packages (path → size). */
    env?(pkg: PackageJson | null, installed: Record<string, number>): Record<string, string>;
    /** Directories its dev server writes CommonJS into and requires from soon after, compiled as written (node-runtime/compile-ahead.ts). */
    compileAhead?: string[];
    /** Options for its dev command, when it would start more Node processes than the server needs (each is a runtime here). */
    devCommand?(command: string, argv: string[]): { execArgv: string[]; argv: string[] } | null;
    /**
     * Files its dev server needs before it starts that a project's `prepare` script makes on a local
     * install (an install here runs no lifecycle scripts): added to the mounted files, never in place of
     * the project's own.
     */
    mountFiles?(files: FileTree): Record<string, string>;
    /**
     * What of the project the runtime cannot run, said before anything is installed (the node
     * runtime's probe): a reason, or null. `app` is the workspace package that runs, if not the root.
     */
    unsupported?(files: FileTree, app: string | undefined): string | null;
  };
  /** How the Docker reference (reference/docker.ts) starts its dev server: the script and the arguments for where it listens. */
  reference?: { script(pkg: PackageJson | null): string; listen(host: string, port: number): string[] };
}

/**
 * An empty .svelte-kit/tsconfig.json beside each tsconfig.json or jsconfig.json that extends it, where
 * there is none (#202). The template's tsconfig extends it, and `svelte-kit sync` (the `prepare`
 * script) writes it on a local install. Vite 8 fails to transform a TypeScript module when an
 * "extends" target is missing, which it does before sveltekit() writes the file when an earlier
 * plugin loads one in configureServer; sveltekit() then overwrites the stub with the full config.
 */
function svelteKitTsconfigStubs(files: FileTree): Record<string, string> {
  const stubs: Record<string, string> = {};
  for (const [path, content] of Object.entries(files)) {
    const m = /^((?:[^/]+\/)*)[jt]sconfig\.json$/.exec(path);
    if (!m || typeof content !== 'string' || m[1].split('/').includes('node_modules')) continue;
    if (!/["'](?:\.\/)?\.svelte-kit\/tsconfig\.json["']/.test(content)) continue;
    const stub = `${m[1]}.svelte-kit/tsconfig.json`;
    if (!(stub in files)) stubs[stub] = '{}\n';
  }
  return stubs;
}

/**
 * A Next.js handler written in Go (Next.js 16.5's `route.go` in the app directory, `proxy.go` beside
 * it): Turbopack compiles it with the Go toolchain into a program that listens on 127.0.0.1, and Next.js
 * proxies to it. The runtime has no native Go: an app that lists Go's WebAssembly build
 * (@swissspidy/go-wasi, GO_WASI) runs that (TURBOPACK_GO, see `env` below), and the route is a
 * WebAssembly program (ADR 0077). Without it, a route.go answers 500, with experimental.goRoutes on or
 * off (docs/research/turbopack-wasm/README.md, "Go routes"). proxy.go is a handler only with goRoutes on:
 * without it, Next.js does not look for one. Only the app directory Next.js uses counts (app/, else
 * src/app/), and not its private folders (_name). A goRoutes set to anything but `false` (a variable,
 * an expression) counts as on. An app whose `next` dependency is older than 16.5 has none: route.go is
 * not one of its page extensions.
 */
function nextGoHandler(files: FileTree, app: string | undefined): string | null {
  const root = app ? `${app.replace(/\/+$/, '')}/` : '';
  const packageJson = files[`${root}package.json`];
  if (nextBefore('16.5', packageJson)) return null;
  // go-wasi serves Go only through Turbopack (TURBOPACK_GO): an app that forces webpack still has none.
  const webpack = forcesWebpack(packageJson);
  if (dependsOn(GO_WASI, packageJson) && !webpack) return null;
  const rels = Object.keys(files).filter((p) => p.startsWith(root)).map((p) => p.slice(root.length));
  // Next.js reads app/ and pages/ at the root, else in src/, and proxy.go beside them; it builds
  // neither route.go nor proxy.go without experimental.goRoutes (a route.go answers 500 saying so).
  const has = (dir: string) => rels.some((p) => p.startsWith(dir));
  const level = !has('app/') && !has('pages/') && (has('src/app/') || has('src/pages/')) ? 'src/' : '';
  const route = new RegExp(`^${level}app/(?:[^_/][^/]*/)*route\\.go$`);
  // Comments left out (a line comment does not start after a colon: not a URL's //). A shorthand
  // `experimental: { goRoutes }` is a variable's value, so on like any value but `false`; a goRoutes
  // elsewhere (an import, a destructuring) is not the setting, and an explicit `goRoutes: false` wins.
  const config = (p: string) => codeOnly(String(files[`${root}${p}`]));
  const on = (code: string) => !/\bgoRoutes\s*:\s*false\b/.test(code) && (/\bgoRoutes\s*:\s*(?!false\b)[^\s,}]/.test(code) || /\bexperimental\s*:\s*\{[^{}]*?(?:[{,]|^)\s*goRoutes\s*[,}]/.test(code.replace(/\bexperimental\s*:\s*\{/g, '$&,')));
  const goRoutes = rels.some((p) => /^next\.config\.[cm]?[jt]s$/.test(p) && on(config(p)));
  if (!goRoutes) return null;
  const found = rels.find((p) => route.test(p) || p === `${level}proxy.go`);
  if (found === undefined) return null;
  return webpack && dependsOn(GO_WASI, packageJson)
    ? `${root}${found}: Next.js handlers written in Go (route.go, proxy.go) are built by Turbopack, and this app runs next dev with --webpack: drop --webpack to use ${GO_WASI}`
    : `${root}${found}: Next.js handlers written in Go (route.go, proxy.go) need the Go toolchain: add ${GO_WASI} (Go built for WebAssembly) to the app's devDependencies`;
}

/**
 * Turbopack and SWC built for WebAssembly (packages/next-turbopack-wasi), one version per Next.js
 * release. The install puts the build for the installed next in next's own node_modules where one
 * exists (WASM_BUILDS in adapters/node/install-rules.ts); an app may also list it itself.
 */
export const NEXT_TURBOPACK_WASI = '@swissspidy/next-turbopack-wasi';

/** Go's toolchain built for WebAssembly (packages/go-wasi), whose `go` runs under node:wasi. */
export const GO_WASI = '@swissspidy/go-wasi';

/** Whether a package.json lists `name` in its dependencies or devDependencies. */
function dependsOn(name: string, packageJson: FileContent | undefined): boolean {
  if (typeof packageJson !== 'string') return false;
  try {
    const pkg = parsePackageJson<PackageJson>(packageJson);
    return Object.hasOwn(pkg.dependencies ?? {}, name) || Object.hasOwn(pkg.devDependencies ?? {}, name);
  } catch {
    return false;
  }
}

/**
 * Whether a Next.js app runs `next dev` with Turbopack, as Next.js 16 does unless told `--webpack`:
 * when its install has Turbopack's WebAssembly build (`installed`: the installed files, by path),
 * and its dev script (or start, without one) does not ask for webpack, in itself or in a script it
 * runs (`"dev": "npm run dev:webpack"`). Otherwise webpack, with SWC's WebAssembly build.
 */
export function nextTurbopack(pkg: PackageJson | null | undefined, installed: Record<string, number>): boolean {
  const has = `node_modules/next/node_modules/${NEXT_TURBOPACK_WASI}/package.json` in installed || `node_modules/${NEXT_TURBOPACK_WASI}/package.json` in installed;
  return has && !runsWebpack(pkg);
}

/** Whether the script the app is started with (dev, else start, and what it runs) passes `--webpack`. */
function runsWebpack(pkg: PackageJson | null | undefined): boolean {
  const scripts = pkg?.scripts ?? {};
  return scriptsRun(scripts, scripts.dev !== undefined ? 'dev' : 'start').some((s) => /(?:^|\s)--webpack(?:\s|$)/.test(s));
}

/** runsWebpack, from a package.json's text. */
function forcesWebpack(packageJson: FileContent | undefined): boolean {
  if (typeof packageJson !== 'string') return false;
  try {
    return runsWebpack(parsePackageJson<PackageJson>(packageJson));
  } catch {
    return false;
  }
}

/** A package script and the scripts it runs (`npm run x`, `pnpm x`, `yarn run x`, `bun run x`), each once. */
function scriptsRun(scripts: Record<string, unknown>, name: string, seen = new Set<string>()): string[] {
  const script = Object.prototype.hasOwnProperty.call(scripts, name) ? scripts[name] : undefined;
  if (typeof script !== 'string' || seen.has(name)) return [];
  seen.add(name);
  const run = [script];
  for (const m of script.matchAll(/(?:^|[\s;&|(])(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/g)) run.push(...scriptsRun(scripts, m[1], seen));
  return run;
}

/**
 * Whether a package.json's `next` dependency is older than `version` (major.minor), from the first
 * version its range names. False when that cannot be told (no package.json, a tag such as `canary`).
 */
function nextBefore(version: string, packageJson: FileContent | undefined): boolean {
  let spec: unknown;
  if (typeof packageJson !== 'string') return false;
  try {
    const pkg = parsePackageJson<PackageJson>(packageJson);
    spec = pkg.dependencies?.next ?? pkg.devDependencies?.next;
  } catch {
    return false;
  }
  const m = typeof spec === 'string' ? /(\d+)\.(\d+)/.exec(spec) : null;
  if (!m) return false;
  const [major, minor] = version.split('.').map(Number);
  return Number(m[1]) < major || (Number(m[1]) === major && Number(m[2]) < minor);
}

/**
 * A config's code, with its comments and string contents removed: strings are matched first, so a
 * `//` inside one (a URL) is not a comment, and a comment's text (`// goRoutes: true`) is not code. A
 * quoted `"goRoutes"` (a key) is kept, unquoted.
 */
function codeOnly(source: string): string {
  return source.replace(/("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_m, string?: string) => (string ? (/^(["'`])goRoutes\1$/.test(string) ? 'goRoutes' : '""') : ' '));
}

const configFile = (name: string) => (paths: string[]) => paths.some((p) => new RegExp(`^${name}\\.config\\.[cm]?[jt]s$`).test(p));

/** The frameworks, in the order detection tries them: the ones built on Vite before Vite. */
export const FRAMEWORKS: Record<Exclude<Framework, 'unknown'>, FrameworkInfo> = {
  next: {
    title: 'Next.js',
    detect: (deps, paths) => 'next' in deps || configFile('next')(paths),
    buildDirs: ['.next'],
    quietEnv: { NEXT_TELEMETRY_DISABLED: '1' },
    node: {
      /**
       * SWC's WebAssembly build (there is no native SWC in the browser), and next.config.ts loaded
       * with Node's own type stripping, as `--experimental-next-config-strip-types` does. The default
       * path transpiles it with SWC to CommonJS, which SWC's WebAssembly build stopped doing in
       * Next.js 16 (it leaves the module ESM). An app whose install has Turbopack's WebAssembly build
       * (nextTurbopack) runs Turbopack on it instead: its bindings in place of the native ones,
       * and no NEXT_TEST_WASM, which would mean webpack (see SOURCE_PATCHES in install-rules.ts). Its
       * threads' file descriptors are the main thread's (NEXT_TURBOPACK_WASI_FS=main): a thread's file
       * system calls are answered by its parent, which could not while it waited on a file server.
       * Stopped (SIGTERM, see devCache.stop), it persists its cache before it exits
       * (__NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN: project.shutdown() instead of onExit()).
       * Its Go (route.go) is go-wasi's when the app installed it (TURBOPACK_GO: a path, which the
       * runtime's shell runs as a Node program, where `go` on PATH would be a native program).
       */
      env: (pkg, installed) => ({
        ...(nextTurbopack(pkg, installed) ? { NEXT_TEST_WASM: '', __INTERNAL_CUSTOM_TURBOPACK_BINDINGS: NEXT_TURBOPACK_WASI, NEXT_TURBOPACK_WASI_FS: 'main', __NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN: '1' } : { NEXT_TEST_WASM: '1' }),
        ...(nextTurbopack(pkg, installed) && `node_modules/${GO_WASI}/package.json` in installed ? { TURBOPACK_GO: `/app/node_modules/${GO_WASI}/go.cjs` } : {}),
        __NEXT_NODE_NATIVE_TS_LOADER_ENABLED: 'true',
      }),
      /** next dev's server chunks (.next/server before Next.js 16). */
      compileAhead: ['.next/dev/server', '.next/server'],
      unsupported: nextGoHandler,
    },
    reference: { script: () => 'dev', listen: (host, port) => ['-H', host, '-p', String(port)] },
  },
  angular: {
    title: 'Angular',
    detect: (deps, _paths, files) => '@angular/core' in deps || 'angular.json' in files,
    buildDirs: ['.angular'],
    devCaches: ['.angular/cache'],
    quietEnv: { NG_CLI_ANALYTICS: 'false' },
    node: {
      sparesAtMount: true,
      /**
       * The Angular CLI compiles TypeScript on its own thread, not in a worker thread
       * (NG_BUILD_PARALLEL_TS=0; the same compilation and diagnostics). A worker thread here is
       * another runtime that loads TypeScript and the Angular compiler again (~1 s of a warm ng
       * serve), for little parallelism.
       */
      env: () => ({ NG_BUILD_PARALLEL_TS: '0' }),
    },
    // Angular CLI projects have "start": "ng serve" and no "dev" script.
    reference: { script: (pkg) => (pkg?.scripts?.dev ? 'dev' : 'start'), listen: (host, port) => ['--host', host, '--port', String(port)] },
  },
  sveltekit: {
    title: 'SvelteKit',
    detect: (deps) => '@sveltejs/kit' in deps,
    buildDirs: ['.svelte-kit'],
    nodeModulesCaches: ['.svelte-kit'],
    node: { sparesAtMount: true, mountFiles: svelteKitTsconfigStubs },
  },
  astro: {
    title: 'Astro',
    detect: (deps, paths) => 'astro' in deps || configFile('astro')(paths),
    buildDirs: ['.astro'],
    nodeModulesCaches: ['.astro'],
    quietEnv: { ASTRO_TELEMETRY_DISABLED: '1' },
    node: { sparesAtMount: true },
  },
  nuxt: {
    title: 'Nuxt',
    detect: (deps, paths) => 'nuxt' in deps || configFile('nuxt')(paths),
    buildDirs: ['.nuxt', '.output'],
    devCaches: ['node_modules/.cache/vite'],
    quietEnv: { NUXT_TELEMETRY_DISABLED: '1' },
    node: {
      sparesAtMount: true,
      /**
       * `nuxt dev` serves from its own process, and once it is ready starts two more (its fork pool)
       * to restart in after a change to nuxt.config, while the app's page loads. With --no-fork it
       * restarts in its own process.
       */
      devCommand: (command, argv) => (/^(nuxt|nuxi)\s+dev(\s|$)/.test(command) && !argv.some((a) => /^--(no-)?fork(=|$)/.test(a)) ? { execArgv: [], argv: [...argv, '--no-fork'] } : null),
    },
  },
  'solid-start': {
    title: 'SolidStart',
    detect: (deps) => '@solidjs/start' in deps,
    buildDirs: ['.vinxi'],
    node: { sparesAtMount: true },
  },
  'react-router': {
    title: 'React Router',
    detect: (deps) => '@react-router/dev' in deps,
    node: {
      sparesAtMount: true,
      /**
       * `react-router dev` relaunches itself as a child process with --conditions=development unless
       * it has them (~2 s). It starts with them instead, as the child it would relaunch (without that
       * child's REACT_ROUTER_DEV_RESTARTED).
       */
      devCommand: (command, argv) => (/^react-router\s+dev(\s|$)/.test(command) ? { execArgv: ['--conditions=development'], argv } : null),
    },
  },
  vite: {
    title: 'Vite',
    detect: (deps, paths) => 'vite' in deps || configFile('vite')(paths),
    nodeModulesCaches: ['.vite'],
    devCaches: ['node_modules/.vite'],
    node: { sparesAtMount: true },
    reference: { script: () => 'dev', listen: (host, port) => ['--host', host, '--port', String(port), '--strictPort'] },
  },
  static: {
    title: 'a static site',
    detect: (_deps, _paths, files, pkg) => !pkg && 'index.html' in files,
  },
};

/** A framework's entry; none for 'unknown'. */
export function frameworkInfo(framework: Framework): FrameworkInfo | undefined {
  return framework === 'unknown' ? undefined : FRAMEWORKS[framework];
}

/**
 * A package.json's text as an object, as Node.js and npm read it: a leading byte order mark (Windows
 * editors write one) is not part of the JSON. Throws on invalid JSON.
 */
export function parsePackageJson<T = PackageJson>(text: string): T {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as T;
}

/** Which framework a project uses, from its dependencies and config files. */
export function detectFramework(files: FileTree, pkg: PackageJson | null): Framework {
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const paths = Object.keys(files);
  for (const [name, info] of Object.entries(FRAMEWORKS) as [Exclude<Framework, 'unknown'>, FrameworkInfo][]) if (info.detect(deps, paths, files, pkg)) return name;
  return 'unknown';
}

/** Every framework's value of `field`, in the table's order. */
export function allOf<K extends 'buildDirs' | 'nodeModulesCaches' | 'devCaches'>(field: K): string[] {
  return Object.values(FRAMEWORKS).flatMap((f) => f[field] ?? []);
}
