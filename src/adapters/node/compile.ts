/**
 * Host-side compilation for the node runtime (ADR 0006). Runs native esbuild on
 * code the browser runtime is about to execute; it never runs the code.
 *
 * - ESM → CommonJS (the runtime's loader is CommonJS, like require()).
 * - TypeScript → JavaScript (Node 24 strips types natively).
 * - async generators and for await are lowered, and each native await restores
 *   AsyncLocalStorage's context (see src/node-runtime/await-context.ts).
 * - Code inside webpack's `eval("...")` modules (Next.js dev bundles use the
 *   eval-source-map devtool) is lowered too, in place, keeping direct-eval scope.
 * - Top-level await: such modules become async modules (see tla.ts). With
 *   `asyncModules`, every ES module does, so importers wait for dependencies.
 */
import { createHash } from 'node:crypto';
import * as esbuild from 'esbuild';
import { hasTopLevelAwait, toAsyncModule } from './tla.ts';
import { collidesWithWrapper, ESM_DEFINE, renameCommonJsNames } from './esm-names.ts';
import { esmSourcefile, patchAsyncFunction, patchFunctionImport, patchInterop } from './interop.ts';
import { ESM_MARKER } from '../../node-runtime/names.ts';
import { contextAwaits, mayRewrite } from '../../node-runtime/await-context.ts';

export type CompileKind = 'esm' | 'cjs' | 'ts';
const COMPILE_KINDS = new Set<string>(['esm', 'cjs', 'ts'] satisfies CompileKind[]);

/** eval("<JSON-style string literal>"), as webpack's eval devtools write each module. */
const EVAL_LITERAL = /\beval\(("(?:[^"\\\n]|\\.)*")\)/g;
const PLACEHOLDER = '__sandburg_eval_';
const PLACEHOLDER_CALL = /\beval\("__sandburg_eval_(\d+)"\)/g;
/**
 * Strings by key, least recently used out first once the keys and values hold more than `max`
 * characters: what the host keeps of its compiles. A count alone did not bound them: a compile of
 * next dev's chunks is ~1 MB, and a session that runs many apps compiles new ones for each.
 */
export class StringLru<V extends string | null> {
  private map = new Map<string, V>();
  private chars = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  get size(): number {
    return this.map.size;
  }
  /** Characters held (keys and values). */
  get length(): number {
    return this.chars;
  }
  get(key: string): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }
  set(key: string, value: V): void {
    const known = this.map.get(key);
    if (known !== undefined) {
      this.map.delete(key);
      this.chars -= key.length + (known?.length ?? 0);
    }
    const size = key.length + (value?.length ?? 0);
    if (size > this.max) return;
    this.map.set(key, value);
    this.chars += size;
    for (const [k, v] of this.map) {
      if (this.chars <= this.max) break;
      this.map.delete(k);
      this.chars -= k.length + (v?.length ?? 0);
    }
  }
}

/** Lowered eval literals: the replacement literal, or null when it stays as it is (keys are whole modules, with their source maps). */
const loweredEvals = new StringLru<string | null>(64 << 20);

/**
 * What esbuild lowers: async generators and for await (to generators and native awaits), and
 * import() (to require, through the runtime's loader). Async functions stay native, their awaits
 * rewritten to restore AsyncLocalStorage's context (contextAwaits); code whose awaits cannot be
 * rewritten has its async functions lowered too (LOWER_ASYNC), as all code was before.
 */
const LOWER = { 'async-generator': false, 'for-await': false, 'dynamic-import': false } as const;
const LOWER_ASYNC = { ...LOWER, 'async-await': false } as const;
/** Compiles by key (compileForRuntime); those that go out are still on disk (CompileStore). */
const cache = new StringLru<string>(128 << 20);

/** Whether any of the project's source files uses top-level await (TypeScript is stripped first). */
export function projectHasTopLevelAwait(files: Record<string, string>): boolean {
  return Object.entries(files).some(([path, code]) => {
    const loader = tlaLoader(path, code);
    if (!loader) return false;
    try {
      return hasTopLevelAwait(loader === 'js' ? code : esbuild.transformSync(code, { loader, target: 'esnext', logLevel: 'silent' }).code);
    } catch {
      return false;
    }
  });
}

/** projectHasTopLevelAwait with an asynchronous transform (esbuild's WebAssembly build in a browser). */
export async function projectHasTopLevelAwaitAsync(files: Record<string, string>, transform: (code: string, options: esbuild.TransformOptions) => Promise<string>): Promise<boolean> {
  for (const [path, code] of Object.entries(files)) {
    const loader = tlaLoader(path, code);
    if (!loader) continue;
    try {
      if (hasTopLevelAwait(loader === 'js' ? code : await transform(code, { loader, target: 'esnext', logLevel: 'silent' }))) return true;
    } catch {
      // not valid code: not this file
    }
  }
  return false;
}

function tlaLoader(path: string, code: string): esbuild.Loader | null {
  if (!/\bawait\b/.test(code)) return null;
  return /\.[cm]?tsx$/.test(path) ? 'tsx' : /\.[cm]?ts$/.test(path) ? 'ts' : /\.jsx$/.test(path) ? 'jsx' : 'js';
}

const MODULE_SYNTAX = /^\s*(import\s*[\w{*'"]|export\s+[\w{*]|export\s*\{)/m;

/** A transform the compiler needs: esbuild's, synchronous on the host, asynchronous in a browser. */
interface TransformStep {
  code: string;
  options: esbuild.TransformOptions;
  /** A failure is answered with null instead of failing the compilation. */
  optional?: boolean;
}

/**
 * Starts esbuild's services before the first compile needs them: its synchronous API starts a
 * worker and the esbuild process on first use (~50 ms, 122 ms on a busy host in a cold Vite run's
 * first compile), the asynchronous one its own process (the first transforms of installed files).
 */
export function warmCompiler(): void {
  setImmediate(() => {
    try {
      esbuild.transformSync('', { loader: 'js' });
    } catch {
      // the first compile starts it
    }
    esbuild.transform('', { loader: 'js' }).catch(() => {});
  });
}

function runSync(steps: Generator<TransformStep, string, string>): string {
  let step = steps.next();
  while (!step.done) {
    let out: string | null;
    try {
      out = esbuild.transformSync(step.value.code, step.value.options).code;
    } catch (e) {
      if (!step.value.optional) throw e;
      out = null;
    }
    step = steps.next(out as string);
  }
  return step.value;
}

/** A compile's output by its key (see compileForRuntime), if it is cached. */
export function compiled(key: string): string | undefined {
  return cache.get(key) ?? stored(key);
}

/** Compiles kept across processes, by key: set by the node adapter (index.ts), which keeps them under .sandburg/. */
export interface CompileStore {
  read(key: string): string | undefined;
  write(key: string, out: string): void;
}
let store: CompileStore | null = null;
export function storeCompiles(s: CompileStore): void {
  store = s;
}

function stored(key: string): string | undefined {
  const out = store?.read(key);
  if (out !== undefined) remember(key, out);
  return out;
}

function remember(key: string, out: string): void {
  cache.set(key, out);
}

export function compileForRuntime(code: string, path: string, kind: CompileKind, opts: { asyncModules?: boolean } = {}): string {
  // The key is what the runtime asks for by digest (worker.ts, compile-ahead.ts), in the disk store
  // all projects share: a known kind and an absolute path without NUL keep "kind[\0async]\0path\0code"
  // one compile's (sync "async\0/x.js", or sync "async" with code "/x.js\0C", was async "/x.js").
  // Both come from a page's query; the runtime's paths are all absolute (vfs.ts norm).
  if (!COMPILE_KINDS.has(kind)) throw new Error(`unknown compile kind: ${String(kind)}`);
  if (!path.startsWith('/') || path.includes('\0')) throw new Error(`not an absolute module path without NUL: ${JSON.stringify(path)}`);
  const key = createHash('sha256').update(kind).update(opts.asyncModules ? '\0async' : '').update('\0').update(path).update('\0').update(code).digest('hex');
  const hit = compiled(key);
  if (hit !== undefined) return hit;
  const out = runSync(compileSteps(code, path, kind, opts));
  remember(key, out);
  store?.write(key, out);
  return out;
}

/**
 * The same compilation with an asynchronous transform: esbuild's WebAssembly build, which has no
 * synchronous API in a browser (the static demos compile what they did not record, ADR 0015).
 */
export async function compileForRuntimeAsync(
  code: string,
  path: string,
  kind: CompileKind,
  opts: { asyncModules?: boolean },
  transform: (code: string, options: esbuild.TransformOptions) => Promise<string>,
): Promise<string> {
  const steps = compileSteps(code, path, kind, opts);
  let step = steps.next();
  while (!step.done) {
    let out: string | null;
    try {
      out = await transform(step.value.code, step.value.options);
    } catch (e) {
      if (!step.value.optional) throw e;
      out = null;
    }
    step = steps.next(out as string);
  }
  return step.value;
}

/**
 * The compilation, yielding each esbuild transform it needs and taking back its output. A converted
 * ES module that declares a name of its wrapper esbuild did not rename is compiled again with the
 * names renamed first (see esm-names.ts).
 */
function* compileSteps(code: string, path: string, kind: CompileKind, opts: { asyncModules?: boolean }): Generator<TransformStep, string, string> {
  const out = yield* compileOnce(code, path, kind, opts, false);
  return out.startsWith(ESM_MARKER) && collidesWithWrapper(out) ? yield* compileOnce(code, path, kind, opts, true) : out;
}

function* compileOnce(code: string, path: string, kind: CompileKind, opts: { asyncModules?: boolean }, rename: boolean): Generator<TransformStep, string, string> {
  // A hashbang (a package's bin script) is only valid as the very first line, and the ESM marker
  // goes before the code: blanked, keeping the line count.
  code = code.replace(/^#!.*/, '');
  let out = patchFunctionImport(patchAsyncFunction(kind === 'cjs' && /\beval\("/.test(code) ? yield* lowerEvalSteps(code) : code));
  let loader: esbuild.Loader = kind === 'ts' ? (path.endsWith('x') ? 'tsx' : 'ts') : 'js';
  // Code from an ES module is marked: the loader resolves its requests with import conditions, and
  // runs it in the wrapper ESM_DEFINE is for.
  const marked = kind !== 'cjs' && (kind === 'esm' || MODULE_SYNTAX.test(code));
  if (kind !== 'cjs') {
    // Types (and JSX) first, keeping the module syntax, so the rewrites below see plain JavaScript.
    const needsJs = rename || (opts.asyncModules && MODULE_SYNTAX.test(out)) || /\bawait\b/.test(out) || /\b(require|module|exports|__dirname|__filename)\b/.test(out);
    if (needsJs) {
      let js = loader === 'js' ? out : yield { code: out, options: { loader, sourcefile: path, target: 'esnext', logLevel: 'silent' } };
      if (rename) js = renameCommonJsNames(js);
      if ((opts.asyncModules && MODULE_SYNTAX.test(js)) || hasTopLevelAwait(js)) js = toAsyncModule(js);
      out = js;
      loader = 'js';
    }
  }
  // A webpack dev chunk (next dev) is mostly eval("<module>") string literals, lowered above. The final
  // transform only needs the code around them: it runs on a skeleton with each literal replaced by a
  // placeholder, and the literals go back after (a 6 MB vendor chunk: 183 ms -> a few ms).
  const literals: string[] = [];
  const skeleton = kind === 'cjs' && out.includes('eval("') ? out.replace(EVAL_LITERAL, (_m, literal: string) => `eval("${PLACEHOLDER}${literals.push(literal) - 1}")`) : out;
  const options: esbuild.TransformOptions = {
    loader,
    format: kind === 'cjs' ? undefined : 'cjs',
    sourcefile: kind === 'esm' && loader === 'js' ? esmSourcefile(path) : path,
    target: 'es2022',
    supported: LOWER,
    define: kind === 'cjs' ? undefined : marked ? ESM_DEFINE : { 'import.meta.url': '__sandburg_import_meta_url', 'import.meta.dirname': '__dirname', 'import.meta.filename': '__filename', 'import.meta.resolve': 'module.metaResolve' },
    logLevel: 'silent',
  };
  // The eval literals' placeholders are strings: the rewrite leaves them as they are.
  const lowered = { ...options, supported: LOWER_ASYNC };
  const transformed = mayRewrite(skeleton) ? (contextAwaits(yield { code: skeleton, options }) ?? (yield { code: skeleton, options: lowered })) : yield { code: skeleton, options: lowered };
  out = transformed;
  if (literals.length) {
    let restored = 0;
    out = transformed.replace(PLACEHOLDER_CALL, (_m, i: string) => (restored++, `eval(${literals[Number(i)]})`));
    // Every placeholder must come back as it went in; otherwise transform the whole code.
    if (restored !== literals.length) {
      const whole = skeleton.replace(PLACEHOLDER_CALL, (_m, i: string) => `eval(${literals[Number(i)]})`);
      const wholeOptions: esbuild.TransformOptions = { loader, sourcefile: path, target: 'es2022', supported: LOWER, logLevel: 'silent' };
      const wholeLowered = { ...wholeOptions, supported: LOWER_ASYNC };
      out = mayRewrite(whole) ? (contextAwaits(yield { code: whole, options: wholeOptions }) ?? (yield { code: whole, options: wholeLowered })) : yield { code: whole, options: wholeLowered };
    }
  }
  if (marked) out = `${ESM_MARKER}\n${out}`;
  return patchInterop(out);
}

/**
 * Lowers the code in each `eval("<string literal>")`. The literal is a JSON-style
 * double-quoted string (webpack emits JSON.stringify output), so it can be
 * matched, decoded and re-encoded exactly. The call stays a direct eval.
 * Yields each transform; a null answer (the transform failed) keeps that eval as it was.
 */
function* lowerEvalSteps(code: string): Generator<TransformStep, string, string> {
  let out = '';
  let last = 0;
  for (const m of code.matchAll(EVAL_LITERAL)) {
    // A chunk webpack writes again after an edit holds mostly the same modules: each literal is
    // lowered once (next dev's vendor chunk: 273 modules, 13 new after the first edit).
    let replacement = loweredEvals.get(m[1]);
    if (replacement === undefined) {
      replacement = null;
      let inner: string | null = null;
      try {
        inner = JSON.parse(m[1]) as string;
      } catch {
        // not a JSON-style literal: left as it is
      }
      if (inner !== null && /\basync\b|\bawait\b|\bimport\s*\(/.test(inner)) {
        const sourceUrl = /\n\/\/# sourceURL=[^\n]*$/.exec(inner)?.[0] ?? '';
        const rewrite = mayRewrite(inner);
        let lowered: string | null = yield { code: inner, options: { loader: 'js', target: 'es2022', supported: rewrite ? LOWER : LOWER_ASYNC, logLevel: 'silent' }, optional: true };
        if (lowered !== null && rewrite) lowered = contextAwaits(lowered) ?? (yield { code: inner, options: { loader: 'js', target: 'es2022', supported: LOWER_ASYNC, logLevel: 'silent' }, optional: true });
        if (lowered !== null) replacement = JSON.stringify(patchInterop(lowered) + sourceUrl);
      }
      loweredEvals.set(m[1], replacement);
    }
    if (replacement === null) continue;
    out += code.slice(last, m.index) + `eval(${replacement})`;
    last = m.index + m[0].length;
  }
  return last ? out + code.slice(last) : code;
}
