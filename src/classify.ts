/**
 * Failure classification (ADR 0001, decision 3). Rules run in order and the
 * first match wins; each result names its rule so a disagreement with the
 * Docker reference can be traced back to the rule that caused it.
 */
import { builtinModules } from 'node:module';
import type { CheckResult, Failure, PageError, PhaseName, PhaseRecord, ProbeVerdict } from './types.ts';
import { describeFinding, packageName, type SourceFinding } from './source-check.ts';

/** Node's built-in modules (`sqlite` is only listed with its prefix, as node:sqlite). */
const NODE_BUILTINS = [...builtinModules.filter((m) => !m.startsWith('node:')), 'sqlite'];

/**
 * A Node.js module the runtime stubs, named as a module ("net.Socket", "'node:dgram'",
 * "child_process.fork"), then that it is not supported or implemented, on one line; not a part of a
 * host or a path ("https://api.weather.net/…"). The two are looked for apart, as one pattern for both
 * backtracks over the rest of the line from every name: seconds on an app's long line.
 */
const STUBBED_MODULE = /(?<![\w./@-])(?:net|tls|dgram|dns|cluster|worker_threads|child_process)\b(?!-|\/(?!promises\b))/i;
const NOT_SUPPORTED = /not (?:supported|implemented)/i;
const stubbedBuiltin = {
  test: (text: string) =>
    text.split('\n').some((line) => {
      const at = line.search(STUBBED_MODULE);
      return at >= 0 && NOT_SUPPORTED.test(line.slice(at));
    }),
};

/**
 * Error texts that point at a limitation of the in-browser runtime, not the app. Each takes linear
 * time: the texts are the app's.
 */
const RUNTIME_SIGNATURES: { rule: string; pattern: { test(text: string): boolean } }[] = [
  { rule: 'signature:bare-specifier', pattern: /Failed to resolve module specifier|Relative references must start with/i },
  { rule: 'signature:native-addon', pattern: /\.node['"]? (?:is not|cannot)|native (?:module|addon)|node-gyp|NODE_MODULE_VERSION/i },
  { rule: 'signature:stubbed-builtin', pattern: stubbedBuiltin },
  // A Node.js built-in the runtime does not implement.
  { rule: 'signature:missing-builtin', pattern: new RegExp(`Cannot find module ['"](?:node:)?(?:${NODE_BUILTINS.join('|')})(?:/[a-z_/]+)?['"]`) },
  // The runtime's emulated Node.js is older than the framework requires.
  { rule: 'signature:node-version', pattern: /Node\.js version >=? ?v?\d+(?:\.\d+)* is required|requires Node\.js/i },
  // esbuild's WebAssembly build, which the runtime installs in place of esbuild's binary (install-rules.ts).
  // Not "Cannot find module 'esbuild-wasm'": the runtime's shim reads the build from its path (a failure
  // there is ENOENT), so that is the app's own require of a package it does not declare.
  { rule: 'signature:esbuild-wasm', pattern: /esbuild(?:-wasm)?[^\n]{0,200}?(?:initialize|not available)/i },
  // The runtime's own worker failed to boot.
  { rule: 'signature:runtime-worker', pattern: /Initializing node worker failed/i },
  // A package's WebAssembly build trapped in one of its threads (a native build would have crashed too).
  { rule: 'signature:wasm-thread-crash', pattern: /a WebAssembly thread crashed/ },
];

/** A runtime's own download came back broken (an error page instead of an archive, a reset). */
const INFRA_SIGNATURE = /^npm registry: |runtime asset failed to load|404 Not Found - GET https:\/\/registry\.npmjs\.org\/[^\s/]+(?:\/[^\s/]+)?\/-\/[^\s/]+\.tgz|Could not unzip file\. Error code: \d+\. File size: \d+ bytes|ERR_TUNNEL_CONNECTION_FAILED|ECONNRESET|socket hang up|upstream proxy refused/i;

/**
 * npm cannot find a package or version (ETARGET, or E404 for a package document), or the host a git
 * dependency's repository, branch, tag or commit (git-packages.ts). A 404 for a tarball
 * (`/-/name-1.2.3.tgz`) of a version the registry lists is the registry catching up, not the app.
 */
const UNRESOLVABLE_DEPENDENCY = /No matching version found for|404 Not Found - GET https:\/\/registry\.npmjs\.org\/(?:@[^/\s]+%2[fF]|@[^/\s]+\/)?[^/\s-][^/\s]* - Not found|^git: \S+: (?:repository not found|no tag in semver:|no branch or tag named|"[^"]*" is no branch or tag|commit [0-9a-f]{40} not found)/m;

/**
 * A package's WebAssembly build trapped on the dev server (rolldown's binding in Vite: "memory access
 * out of bounds"). The project's code does not reach WebAssembly memory, and the same files run when
 * started again: the runtime's fault, not the app's.
 */
const WASM_TRAP = /\b(?:memory access out of bounds|unreachable(?: code should not be)? executed)\b/;

const RUNTIME_BOOT_FETCH = /Failed to fetch dynamically imported module|WebWorker failed to load|Failed to register a ServiceWorker/i;

/** Compile errors reported by dev servers and esbuild for the project's sources. */
const COMPILE_ERROR = /Module build failed|Failed to compile|Transform failed with \d+ error|\[plugin:vite:[a-z-]+\]|Expected [^\n]{1,40} but found|Unexpected token|Unterminated (string|template)/i;

/** JSON.parse's report of text that is not JSON (an HTML page fetched as data): the app's code ran, it compiled. */
const JSON_PARSE_ERROR = /is not valid JSON|in JSON at position \d/;
/** A bundler's report of a project file that does not parse, a .json one included (webpack's, Vite's). */
const MODULE_PARSE_ERROR = /Module parse failed|\[plugin:vite:json\]/;

/** Whether a text reports a compile error, on a line that is not JSON.parse's error at run time. */
const compileError = (text: string) => text.split('\n').some((line) => COMPILE_ERROR.test(line) && (!JSON_PARSE_ERROR.test(line) || MODULE_PARSE_ERROR.test(line)));

/** What a run recorded, for classify(). */
export interface ClassifyInput {
  probe: ProbeVerdict | null;
  phases: PhaseRecord[];
  checks: CheckResult[];
  pageErrors: PageError[];
  /** Errors the runtime logged about the project (e.g. NextDevServer's transform errors); used for compile errors only. */
  runtimeErrors?: string[];
  /** The app's output (stdout and stderr), line by line: dev servers report compile errors there. */
  runtimeOutput?: string[];
  /** Where in runtimeOutput the ready phase began: what the dev server logged while it served the app's page. */
  readyOutputFrom?: number;
  /** The path of the app's page (the URL the ready phase loads), when known. */
  appPath?: string | null;
  /** Dependency names declared in package.json (dependencies and devDependencies). */
  declaredDependencies: string[];
  /** What checking the project's sources found, when the ready phase stalled long enough to check them (source-check.ts). */
  sourceFindings?: SourceFinding[] | null;
  /** Set when the orchestrator or browser itself failed (crash, offline cache miss). */
  infraError: { phase: PhaseName; message: string } | null;
  /**
   * Set when the run's project ('project-load') or checks file ('checks-load') did not load: the run
   * never started. Its class: app-bug for a project that is there but broken, else unknown.
   */
  setupError?: { rule: 'project-load' | 'checks-load'; class: 'app-bug' | 'unknown'; message: string } | null;
}

/** Why a run failed (the first rule that fires, with its evidence), or null when it did not fail. */
export function classify(input: ClassifyInput): Failure | null {
  // dispose is cleanup: a failure there is recorded but never decides the run's class.
  const failedPhase = input.phases.find((p) => p.name !== 'dispose' && (p.status === 'failed' || p.status === 'timeout'));
  const failedChecks = input.checks.filter((c) => c.blocking && (c.status === 'failed' || c.status === 'error'));
  // A run whose project or checks file did not load failed, whatever phases and checks it records.
  if (input.setupError) return failure(input.setupError.class, 'probe', input.setupError.rule, input.setupError.message, []);
  if (!failedPhase && failedChecks.length === 0 && input.probe?.verdict !== 'unsupported') return null;

  const appErrors = input.pageErrors.filter((e) => e.source === 'app').map((e) => e.message);
  // Importing a package the project never declared fails in any environment: that is the app's bug.
  const output = (input.runtimeOutput ?? []).map((l) => l.replace(ANSI, ''));
  const undeclared = undeclaredImport([failedPhase?.error?.message ?? '', ...appErrors, ...(input.runtimeErrors ?? []), ...output], input.declaredDependencies);
  if (undeclared && failedPhase?.status === 'timeout') {
    return failure('app-bug', failedPhase.name, 'undeclared-import', `imports undeclared package "${undeclared}"`, appErrors);
  }
  // A dev server that cannot compile the project waits for a fix instead of serving it (ng serve).
  const devError = failedPhase ? devServerCompileError(input.runtimeOutput ?? []) : null;
  if (failedPhase?.status === 'timeout' && devError && !matchSignature([devError])) {
    return failure('app-bug', failedPhase.name, 'compile-error', devError, [devError]);
  }
  // A ready phase that timed out with nothing better to say: what the source check found in the app's
  // files (one it read does not parse, or imports a package neither declared nor installed), as
  // SolidStart hangs on either and says nothing. Not when Sandburg's side or the runtime says why.
  const source = sourceTimeout(failedPhase, input, output);
  if (source) return source;
  if (failedPhase?.status === 'timeout') {
    return failure('timeout', failedPhase.name, 'phase-deadline', failedPhase.error?.message ?? `${failedPhase.name} timed out`, []);
  }
  // The runtime could not fetch its own code while booting (before any project code ran).
  if (failedPhase && (failedPhase.name === 'load' || failedPhase.name === 'mount') && RUNTIME_BOOT_FETCH.test(failedPhase.error?.message ?? '')) {
    return failure('infra', failedPhase.name, 'runtime-boot-fetch', failedPhase.error!.message.split('\n')[0], []);
  }
  const infraText = [failedPhase?.error?.message ?? '', ...(input.runtimeErrors ?? [])].find((t) => INFRA_SIGNATURE.test(t));
  if (failedPhase && infraText) {
    return failure('infra', failedPhase.name, 'signature:download-failed', infraText.split('\n').slice(0, 3).join('\n'), []);
  }
  if (input.infraError) {
    return failure('infra', input.infraError.phase, 'infra-error', input.infraError.message, []);
  }
  if (input.probe?.verdict === 'unsupported') {
    return failure('runtime-unsupported', 'probe', 'probe-unsupported', input.probe.reason, []);
  }

  const template = missingAppTemplate(output);
  if (template) {
    return failure('app-bug', failedPhase?.name ?? 'checks', 'missing-app-template', `${template} is missing: SvelteKit renders every page into it`, [`${template} does not exist`, ...appErrors]);
  }
  if (undeclared) {
    return failure('app-bug', failedPhase?.name ?? 'checks', 'undeclared-import', `imports undeclared package "${undeclared}"`, appErrors);
  }
  // A dev server (Vite) could not compile one of the project's files: the app's bug, at that location.
  if (failedPhase && devError && !matchSignature([devError])) {
    return failure('app-bug', failedPhase.name, 'compile-error', devError, [devError, ...appErrors]);
  }
  if (failedPhase) {
    const err = failedPhase.error;
    const message = err?.message ?? `${failedPhase.name} failed`;
    // A dependency version or package that does not exist on the registry fails the same way everywhere.
    if (UNRESOLVABLE_DEPENDENCY.test(message)) return failure('app-bug', failedPhase.name, 'unresolvable-dependency', message.split('\n').slice(0, 3).join('\n'), [message]);
    if (err?.code === 'UNSUPPORTED') return failure('runtime-unsupported', failedPhase.name, 'adapter-code:UNSUPPORTED', message, []);
    if (err?.code === 'APP') return failure('app-bug', failedPhase.name, 'adapter-code:APP', message, []);
    const evidence = [message, ...appErrors];
    const sig = matchSignature(evidence);
    if (sig) return failure('runtime-unsupported', failedPhase.name, sig, message, evidence);
    // In the dev server's output, or in the phase's own error when that is the dev server's report (Vite
    // reports its dependency optimizer's failure to the page) or no stack runs through the project: a trap
    // in the app's own WebAssembly (sql.js in the page) is the app's.
    const devServerTrap = WASM_TRAP.test(message) && (/dependency optimization|Build failed/.test(message) || !hasProjectStack(input.pageErrors));
    const trap = output.find((l) => WASM_TRAP.test(l)) ?? (devServerTrap ? message : undefined);
    if (trap) return failure('runtime-unsupported', failedPhase.name, 'signature:wasm-trap', (trap === message ? message.split('\n').filter((l) => l.trim()).join(' ') : trap).replace(/^\[runtime:std(?:out|err)\] /, ''), [trap, ...evidence]);
    // The project's own source does not compile (dev servers report this for syntax errors).
    const compile = [message, ...appErrors, ...(input.runtimeErrors ?? [])].find(compileError);
    if (compile) return failure('app-bug', failedPhase.name, 'compile-error', compile.split('\n').slice(0, 3).join('\n'), evidence);
    // The runtime came up, but the app never rendered and threw from its own sources.
    if (failedPhase.name === 'ready' && hasProjectStack(input.pageErrors)) {
      return failure('app-bug', 'ready', 'app-error-before-ready', message, appErrors);
    }
    // The dev server could not render the app's page on the server: the error page (a 500) is all the page shows.
    const ssr = failedPhase.name === 'ready' ? serverRenderError(output.slice(input.readyOutputFrom ?? 0), input.appPath ?? null) : null;
    if (ssr) return failure('app-bug', 'ready', ssr.rule, ssr.message, [ssr.message, ...evidence]);
    // What the source check found is not this failure's cause (the app's own error is): it is only noted.
    const read = failedPhase.name === 'ready' && input.sourceFindings?.[0];
    return failure('unknown', failedPhase.name, 'unmatched', message, read ? [...evidence, `the app also read ${read.file}, ${whatIsWrong(read)}`] : evidence);
  }

  const evidence = [...failedChecks.map((c) => `${c.name}: ${c.message ?? c.status}`), ...appErrors];
  const sig = matchSignature(appErrors);
  if (sig) return failure('runtime-unsupported', 'checks', sig, failedChecks[0].message ?? 'check failed', evidence);
  return failure('app-bug', 'checks', 'blocking-check-failed', `${failedChecks.length} blocking check(s) failed`, evidence);
}

/** What is wrong with a file the source check found, in words. */
function whatIsWrong(found: SourceFinding): string {
  return found.rule === 'compile-error' ? `which does not parse: ${describeFinding(found)}` : `which imports "${found.message}", a package it neither declares nor has installed (${found.file}:${found.line})`;
}

/**
 * A ready phase that timed out, as what the source check found in a file the app read (ADR 0067),
 * with evidence that says so. Null for anything but a ready timeout, with nothing found, or when
 * Sandburg's side or the runtime says why: an infra error or a broken download (in the phase's error,
 * the runtime's errors or its output), a runtime signature (a built-in it lacks), a WebAssembly
 * trap in its output, or a probe that found the project unsupported.
 */
function sourceTimeout(failedPhase: PhaseRecord | undefined, input: ClassifyInput, output: string[]): Failure | null {
  const found = failedPhase?.name === 'ready' && failedPhase.status === 'timeout' ? input.sourceFindings?.[0] : undefined;
  if (!found) return null;
  const said = [failedPhase!.error?.message ?? '', ...(input.runtimeErrors ?? []), ...output.map(unprefixed)];
  if (input.infraError || input.probe?.verdict === 'unsupported' || said.some((t) => INFRA_SIGNATURE.test(t) || WASM_TRAP.test(t)) || matchSignature(said)) return null;
  return failure('app-bug', 'ready', found.rule, describeFinding(found), [`ready timed out; the app read ${found.file}, ${whatIsWrong(found)}`, ...input.pageErrors.filter((e) => e.source === 'app').map((e) => e.message)]);
}

/**
 * SvelteKit's page template (src/app.html, or kit.files.appTemplate) is not there: SvelteKit logs
 * "<path> does not exist" and writes no `__SERVER__/internal.js`, so every page answers 500 with
 * "Cannot find module '__SERVER__/internal.js'". The template's path, or null.
 */
function missingAppTemplate(output: string[]): string | null {
  const lines = output.map(unprefixed);
  const failed = lines.findIndex((l) => /Cannot find module ['"]__SERVER__\/internal\.js['"]/.test(l));
  // SvelteKit's load_template throws before it writes the module: the closest such line above the
  // first request that failed for it, not another tool's "… does not exist" elsewhere in the output.
  for (let i = failed - 1; i >= 0; i--) {
    const m = TEMPLATE_MISSING.exec(lines[i]);
    if (m) return m[1];
  }
  return null;
}

/**
 * load_template's error: the configured path relative to the project, as SvelteKit prints it (thrown,
 * so with "Error: " when its stack is logged). A file's path: any name with an extension (not only
 * .html), spaces included, or a path of folders without one (`src/template`); not a message (a
 * "[tag]", "name: …", quotes, a bare word such as "the cache").
 */
const TEMPLATE_MISSING = /^\s*(?:Error: )?((?:\.\.\/)*(?:[\w@$~+-][^:"'<>|*?]*\.[\w-]+|[\w@$~+-][^\s:"'<>|*?/]*(?:\/[^\s:"'<>|*?/]+)+)) does not exist$/;

/** How the browser, esbuild, Vite and Node report an import that resolves to nothing. */
const UNRESOLVED_IMPORT = /(?:Failed to resolve module specifier|Could not resolve|Failed to resolve import|Cannot find (?:module|package)) ["']([^"']+)["']/g;

function undeclaredImport(errors: string[], declared: string[]): string | null {
  for (const text of errors) for (const m of text.matchAll(UNRESOLVED_IMPORT)) {
    // Not a package: a path, a subpath import, a built-in, or an alias ("@/components", "$lib", "~/x";
    // npm names never start with "_": __SERVER__). Capitals count: a legacy package (JSONStream), a typo ("React").
    const pkg = packageName(m[1], true);
    if (pkg && !declared.includes(pkg) && !NODE_BUILTINS.includes(pkg)) return pkg;
  }
  return null;
}

const ANSI = /\x1b\[[0-9;]*m/g;

/** A line of the runtime's output as the program wrote it: without colours and the stream's `[runtime:stdout] ` or `[runtime:stderr] `. */
const unprefixed = (line: string) => line.replace(ANSI, '').replace(/^\[runtime:std(?:err|out)\]\s?/, '');

/**
 * Vite's report of a module it could not compile: "[vite] Internal server error: <message>" (or
 * "Pre-transform error"), then "Plugin: …" and "File: /app/<path>:<line>:<column>". Only files of
 * the project count (not dependencies).
 */
function devServerCompileError(lines: string[]): string | null {
  // Without the stream, and the prefix of a process that concurrently runs ("[client] ").
  const plain = lines.map(unprefixed);
  const clean = plain.map((l) => l.replace(/^\[[\w@:./-]{1,40}\]\s/, ''));
  for (let i = 0; i < clean.length; i++) {
    const head = /(?:Internal server error|Pre-transform error): (.+)/.exec(clean[i]);
    if (!head) continue;
    // The location: a "File:" line below, else the path the message starts with ("/app/src/x.tsx: … (2:14)").
    let at: { path: string; loc: string } | null = null;
    // Vite 8 (oxc, rolldown): "Transform failed with 1 error:", then "[PARSE_ERROR] <message>" and a
    // code frame headed with the file and its location. Its path is relative to the working directory
    // the transform sees: "╭─[ app/src/App.tsx:3:1 ]" (to "/", rolldown's WebAssembly build up to
    // 1.2.15) or "╭─[ src/App.tsx:3:1 ]" (to the dev server's, /app or a folder in it, from 1.2.16 and
    // in native builds).
    let frame: { path: string; loc: string } | null = null;
    let coded: string | null = null;
    // To the next error's report (a code frame can be long), and no further than 60 lines. A report's
    // line has Vite's tag, with the environment's from Vite 6 for a pre-transform error ("[vite] (client)
    // Pre-transform error: …"); it is looked for before a process prefix is removed, which can take a
    // leading "[vite] " with it.
    for (let j = i + 1; j < Math.min(clean.length, i + 60) && !at && !/\[vite\] (?:\([\w$]+\) )?(?:Internal server error|Pre-transform error): /.test(plain[j]); j++) {
      const file = /^\s*File: \/app\/(\S+?)(:\d+:\d+)?$/.exec(clean[j].trim() ? clean[j] : '');
      if (file) at = { path: file[1], loc: file[2] ?? '' };
      const span = /╭─\[\s*(\S+?)(:\d+:\d+)\s*\]/.exec(clean[j]);
      if (span) frame ??= { path: span[1], loc: span[2] };
      // Before and after a process prefix is removed: "[client] [PARSE_ERROR] …" and "[PARSE_ERROR] …".
      const code = /^\s*\[[A-Z_]+\] (.+)$/.exec(clean[j]) ?? /^\s*\[[A-Z_]+\] (.+)$/.exec(plain[j]);
      if (code) coded ??= code[1].trim();
    }
    // Without "File:", a frame alone names a project file only when its path is absolute under /app. A
    // relative one has no known origin: relative to "/" ("app/src/App.tsx", rolldown's WebAssembly build
    // up to 1.2.15) or to the dev server's folder (1.2.16: "src/App.tsx" in /app or in client/, and
    // "app/routes/x.tsx" for a project with an app/ folder), so it names none; another absolute path, or
    // a virtual module's "\0…" or "virtual:…" id, is not the app's.
    if (frame && !at && frame.path.startsWith('/app/')) at = { path: frame.path.slice('/app/'.length), loc: frame.loc };
    else if (frame && at && !at.loc && sameFile(at.path, frame.path)) at = { path: at.path, loc: frame.loc };
    const inline = /^\/app\/([^\s:]+)(:\d+:\d+)?:?\s+(.*?)(?:\s+\((\d+):(\d+)\))?$/.exec(head[1].trim());
    if (!at && inline) at = { path: inline[1], loc: inline[2] ?? (inline[4] ? `:${inline[4]}:${inline[5]}` : '') };
    if (!at || /(^|\/)node_modules\//.test(at.path) || at.path.startsWith('../')) continue;
    const message = inline && inline[1] === at.path ? inline[3] + (inline[4] ? ` (${inline[4]}:${inline[5]})` : '') : /^Transform failed with \d+ errors?:$/.test(head[1].trim()) && coded ? coded : head[1].trim();
    return `${at.path}${at.loc}: ${message}`;
  }
  // esbuild's format (the Angular CLI, Vite's dependency scan): "✘ [ERROR] <message>", then "/app/<path>:<line>:<column>:".
  for (let i = 0; i < clean.length; i++) {
    const head = /✘ \[ERROR\] (.+?)(?: \[plugin [^\]]+\])?$/.exec(clean[i]);
    if (!head) continue;
    for (let j = i + 1; j < Math.min(clean.length, i + 5); j++) {
      const at = /^\s+\/app\/(\S+?:\d+:\d+):$/.exec(clean[j]);
      if (at && !/(^|\/)node_modules\//.test(at[1])) return `${at[1]}: ${head[1].trim()}`;
    }
  }
  return null;
}

/**
 * Whether a code frame's path names the project's file at `path` (relative to /app): an absolute
 * frame path is that file exactly; a relative one is relative to "/", to /app, or to a folder in it
 * (a dev server started in client/), so /app/<path> ends with it.
 */
function sameFile(path: string, framePath: string): boolean {
  if (framePath.startsWith('/')) return framePath === `/app/${path}`;
  return `/app/${path}`.endsWith(`/${framePath}`);
}

function matchSignature(texts: string[]): string | null {
  for (const { rule, pattern } of RUNTIME_SIGNATURES) {
    if (texts.some((t) => pattern.test(t))) return rule;
  }
  return null;
}

/**
 * Where a stack frame names a file of the project, then its location: served to the page by the
 * sandbox's own origin (http://<id>.sandburg.localhost:<port>/, the reference's too; not a CDN's
 * script), bundled by webpack (webpack-internal:///(…)/./pages/index.tsx), or run in the runtime.
 */
const FRAME_LOCATION = /(?:https?:\/\/[\w.-]{0,253}\.sandburg\.localhost(?::\d{1,5})?\/|webpack-internal:\/\/\/(?:\([^)\s]{0,200}\)\/)?\.\/|file:\/\/\/app\/|\(\/app\/)([^\s()]*)/g;
/** What is not the project's own: the runtime's (/@fs/, /@id/, /__sandburg/), Next.js's, dependencies and build output. */
const NOT_PROJECT = /^(?:__virtual__\/\d{1,5}\/)?(?:@|__sandburg\/|_next\/)|(?:^|\/)(?:node_modules|\.next|\.nuxt|\.output|\.svelte-kit|\.angular|\.astro)\//;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro)$/;

/**
 * Whether a text holds a stack frame through the project's own files (not dependencies or runtime
 * code). One pass over it, each location once: a pattern that looked ahead from every URL took
 * seconds on an app's long stacks.
 */
function hasProjectFrame(text: string): boolean {
  for (const m of text.matchAll(FRAME_LOCATION)) {
    // The file's path, without its line and column or query (src/App.tsx?t=1:3:9).
    const path = m[1].split(/[:?]/, 1)[0];
    if (SOURCE_FILE.test(path) && !NOT_PROJECT.test(path)) return true;
  }
  return false;
}

/**
 * A page error's stack, or a console error's text when it reports a thrown error and carries its stack (Angular's ErrorHandler logs
 * what the app threw, "ERROR TypeError: …\n    at …", instead of throwing it; so does SolidStart for its
 * server render's error).
 */
const stackOf = (e: PageError) => e.stack ?? (thrown(e.message) && /\n\s+at /.test(e.message) ? e.message : '');

/**
 * Whether a console error reports a thrown error: its first line names one ("TypeError: …", Angular's
 * "ERROR TypeError: …", "Uncaught (in promise) TypeError: …", Nuxt's "[nuxt] error caught during app
 * initialization TypeError: …", "DOMException: …"). Not a warning that carries a component stack
 * (React's "Warning: Each child in a list …", or the same without "Warning:" in React 19), nor a path
 * whose last segment is named like one ("Loaded module src/components/Error: ok").
 */
function thrown(text: string): boolean {
  const first = text.split('\n', 1)[0];
  return !/^Warning:/.test(first) && /(?<![/\\])\b\w*(?:Error|Exception)\b:/.test(first);
}

function hasProjectStack(errors: PageError[]): boolean {
  return errors.some((e) => e.source === 'app' && hasProjectFrame(stackOf(e)));
}

/**
 * The dev server's report of an error while it rendered the app's page on the server (the page then
 * shows its 500 error page), in what it logged since the ready phase began:
 * - Nuxt: "[request error] [GET] <the app's page>", then "✖ TypeError (500): <message>". Its
 *   "SyntaxError [VITE_ERROR]" is a file of the project that does not compile.
 * - Astro and others: an error line followed by a stack through the project's own files
 *   ("at eval (/app/src/pages/index.astro:30:28)").
 */
/** '/app/' and '/app' are one page; '/' stays '/'. */
const withoutTrailingSlash = (path: string) => path.replace(/(.)\/+$/, '$1');

function serverRenderError(lines: string[], appPath: string | null): { rule: 'server-render-error' | 'compile-error'; message: string } | null {
  const clean = lines.map((l) => l.replace(/^\[runtime:std(?:err|out)\]\s?/, '').replace(/^\[[\w@:./-]{1,40}\]\s(?!\[)/, ''));
  for (let i = 0; i < clean.length; i++) {
    // The request for the app's page, not one of its API's.
    const request = /\[request error\] \[GET\] (\S+)/.exec(clean[i]);
    if (!request || (appPath !== null && withoutTrailingSlash(request[1].split('?')[0]) !== withoutTrailingSlash(appPath))) continue;
    for (let j = i + 1; j < Math.min(clean.length, i + 4); j++) {
      const m = /✖ (\w*Error)(?: \[(\w+)\])? \((5\d\d)\): (.+)$/.exec(clean[j]);
      if (!m) continue;
      const compile = m[1] === 'SyntaxError' || m[2] === 'VITE_ERROR';
      return { rule: compile ? 'compile-error' : 'server-render-error', message: `${m[1]}: ${m[4].trim()}` };
    }
  }
  for (let i = 1; i < clean.length; i++) {
    if (!/^\s+at /.test(clean[i]) || !hasProjectFrame(clean[i])) continue;
    // The error the stack belongs to: the nearest line above that is not a stack frame.
    let k = i - 1;
    while (k > 0 && /^\s+at /.test(clean[k])) k--;
    const head = clean[k].replace(/^\d{2}:\d{2}:\d{2} /, '').trim();
    if (/\b\w*Error\b|\[ERROR\]/.test(head)) return { rule: 'server-render-error', message: head.replace(/^\[ERROR\]\s*/, '') };
  }
  return null;
}

function failure(cls: Failure['class'], phase: PhaseName, rule: string, message: string, evidence: string[]): Failure {
  return { class: cls, phase, rule, message, evidence: evidence.slice(0, 10) };
}
