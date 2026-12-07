#!/usr/bin/env node
'use strict';
/**
 * `go` for WebAssembly: Go's own cmd/go, built for wasip1, runs `go env`, `go list`, `go mod`,
 * `go version` and the rest under Node.js's WASI. It cannot start processes, which `go build` needs for
 * the compiler and the linker, so this runs `go build` itself: `go list -deps` gives the packages, each
 * one not in the standard library is compiled (goroot/pkg/tool/wasip1_wasm/compile.wasm), and the
 * program is linked (link.wasm, beside it) against the standard library's packages, compiled ahead for wasip1/wasm. A build is
 * always for wasip1/wasm, without cgo or assembly in the program's own packages.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { WASI } = require('node:wasi');

const ROOT = __dirname;
const GOROOT = path.join(ROOT, 'goroot');
const STD = path.join(GOROOT, 'pkg', 'wasip1_wasm');
let cachedVersion = null;
function readVersion() {
  return (cachedVersion ??= fs.readFileSync(path.join(GOROOT, 'VERSION'), 'utf8').split('\n')[0]);
}

/** The environment Go's tools see: the caller's, with this toolchain's GOROOT and a GOCACHE. */
function toolEnv(extra = {}) {
  const env = { ...process.env, ...extra, GOROOT, GOTOOLCHAIN: 'local', PWD: process.cwd() };
  env.HOME ||= os.homedir() || '/tmp';
  env.GOCACHE ||= path.join(os.tmpdir(), 'go-wasi-cache');
  for (const [name, value] of Object.entries(env)) if (value === undefined) delete env[name];
  return env;
}

const modules = new Map();
/** A tool's compiled module (bin/go.wasm, goroot/pkg/tool/wasip1_wasm/<name>.wasm), once per process. */
function tool(name) {
  let module = modules.get(name);
  if (!module) {
    module = new WebAssembly.Module(fs.readFileSync(path.join(ROOT, ...(name === 'go' ? ['bin'] : ['goroot', 'pkg', 'tool', 'wasip1_wasm']), `${name}.wasm`)));
    modules.set(name, module);
  }
  return module;
}

/**
 * Runs a tool to its end: its exit code. stdout and stderr are this process's; `capture: 'stdout'`
 * gives back what it wrote to stdout, `capture: 'all'` what it wrote to either.
 */
function run(name, args, { env = toolEnv(), capture = null } = {}) {
  let out = 1;
  let err = 2;
  let file;
  let dir;
  let opened = false;
  try {
    if (capture) {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-wasi-'));
      file = path.join(dir, 'output');
      out = fs.openSync(file, 'w+');
      opened = true;
      if (capture === 'all') err = out;
    }
    const wasi = new WASI({ version: 'preview1', args: [name, ...args], env, preopens: { '/': '/' }, returnOnExit: true, stdout: out, stderr: err });
    const imports = wasi.getImportObject();
    // Each import in a function of its own: Node.js 24's WASI crashes in the linker without (its calls
    // straight from WebAssembly).
    const preview1 = imports.wasi_snapshot_preview1;
    for (const [key, f] of Object.entries(preview1)) preview1[key] = (...a) => f(...a);
    const code = wasi.start(new WebAssembly.Instance(tool(name), imports)) ?? 0;
    if (!capture) return { code, output: '' };
    fs.closeSync(out);
    opened = false;
    const output = fs.readFileSync(file, 'utf8');
    return { code, output };
  } finally {
    if (opened) {
      try {
        fs.closeSync(out);
      } catch {
        // Already closed.
      }
    }
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

/**
 * What the compiler or the linker said, as go build shows it: on stderr under `# <package>`, with the
 * package's directory relative to the current one.
 */
function report(importPath, dir, output) {
  if (!output) return;
  let text = output;
  if (dir) {
    const relative = path.relative(process.cwd(), dir) || '.';
    text = text.split(`${dir}${path.sep}`).join(`${relative.startsWith('.') ? relative : `./${relative}`}${path.sep}`);
  }
  process.stderr.write(`# ${importPath}\n${text.endsWith('\n') ? text : `${text}\n`}`);
}

/** `go build`'s flags this driver understands; those with a value. */
const VALUE_FLAGS = new Set(['o', 'overlay', 'tags', 'mod', 'modfile', 'asmflags', 'gcflags', 'ldflags', 'p', 'pkgdir', 'buildmode', 'compiler']);
/** Passed on to `go list`, which applies them to what it lists. */
const LIST_FLAGS = new Set(['overlay', 'tags', 'mod', 'modfile', 'buildvcs', 'trimpath']);

function parseBuild(args) {
  const flags = new Map();
  const targets = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      targets.push(...args.slice(i + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      targets.push(arg);
      continue;
    }
    const body = arg.replace(/^--?/, '');
    const eq = body.indexOf('=');
    const name = eq < 0 ? body : body.slice(0, eq);
    let value = eq < 0 ? undefined : body.slice(eq + 1);
    if (value === undefined && VALUE_FLAGS.has(name)) {
      if (i + 1 >= args.length) return { error: `go build: flag needs an argument: -${name}` };
      value = args[++i];
    }
    if (!flags.has(name)) flags.set(name, []);
    flags.get(name).push(value ?? 'true');
  }
  return { flags, targets };
}

/**
 * Splits a flag's value into arguments as Go does (cmd/internal/quoted): on spaces, with a field that
 * starts with ' or " running to the same quote. A quote inside a field is part of it.
 */
function splitQuoted(value) {
  const args = [];
  let rest = value;
  for (;;) {
    rest = rest.replace(/^\s+/, '');
    if (!rest) return args;
    if (rest[0] === "'" || rest[0] === '"') {
      const end = rest.indexOf(rest[0], 1);
      if (end < 0) throw new Error(`unterminated ${rest[0]} string in ${value}`);
      args.push(rest.slice(1, end));
      rest = rest.slice(end + 1);
    } else {
      const end = rest.search(/\s/);
      args.push(end < 0 ? rest : rest.slice(0, end));
      rest = end < 0 ? '' : rest.slice(end);
    }
  }
}

/**
 * Whether a package-qualified flag's pattern (-gcflags=<pattern>=<flags>) names a package, as go
 * build matches them: all, std, an import path with `...`, or a path relative to the working directory.
 */
function matchesPattern(pattern, pkg) {
  if (pattern === 'all') return true;
  if (pattern === 'std') return !!pkg.Standard;
  // A trailing /... also matches the path before it (cmd/internal/pkgpattern).
  const wildcard = (text) => new RegExp(`^${text.split('...').map((part) => part.replace(/[.+*?^${}()|[\]\\]/g, '\\$&')).join('.*').replace(/\/\.\*$/, '(/.*)?')}$`);
  if (pattern === '.' || pattern.startsWith('./') || pattern.startsWith('../')) {
    const dir = path.resolve(pattern.replace(/\/\.\.\.$/, ''));
    return pattern.endsWith('/...') ? pkg.Dir === dir || pkg.Dir?.startsWith(`${dir}${path.sep}`) : pkg.Dir === dir;
  }
  return pattern.includes('...') ? wildcard(pattern).test(pkg.ImportPath) : pattern === pkg.ImportPath;
}

/**
 * A package's arguments from a per-package flag (-gcflags, -asmflags): from the last value whose
 * pattern matches it; a value without a pattern is for the packages named on the command line.
 */
function packageFlags(values, pkg) {
  let chosen = [];
  for (const raw of values) {
    // Go trims a value before it looks for a pattern (cmd/go/internal/load/flag.go).
    const value = raw.trim();
    const eq = value.indexOf('=');
    const pattern = eq >= 0 && !value.startsWith('-') ? value.slice(0, eq) : null;
    const flags = pattern === null ? value : value.slice(eq + 1);
    if (pattern === null ? pkg.Match?.length : matchesPattern(pattern, pkg)) chosen = splitQuoted(flags);
  }
  return chosen;
}

/** `go list -json`'s output: one object after another. */
function parseObjects(text) {
  const objects = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') {
      if (depth++ === 0) start = i;
    } else if (c === '}' && --depth === 0) objects.push(JSON.parse(text.slice(start, i + 1)));
  }
  return objects;
}

/** Go's path.Match for one path element at a time (embed patterns). */
function globToRegExp(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '[') {
      let j = i + 1;
      const negated = pattern[j] === '^';
      if (negated) j++;
      let body = '';
      let closed = false;
      for (; j < pattern.length; j++) {
        const ch = pattern[j];
        if (ch === ']') {
          closed = true;
          break;
        }
        if (ch === '\\') {
          if (j + 1 >= pattern.length) return null;
          const esc = pattern[++j];
          body += /[\\\]\-^[]/.test(esc) ? `\\${esc}` : esc;
        } else {
          body += ch === '[' ? '\\[' : ch;
        }
      }
      if (!closed || !body) return null;
      re += `(?!\\/)[${negated ? '^' : ''}${body}]`;
      i = j;
    } else if (c === '\\') {
      if (i + 1 >= pattern.length) return null;
      re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    } else re += c.replace(/[.+^${}()|]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return null;
  }
}

/** compile's -embedcfg for a package: each pattern's files (what go list resolved) and where they are. */
function embedConfig(pkg, replace) {
  const patterns = {};
  const files = {};
  for (const raw of pkg.EmbedPatterns ?? []) {
    const pattern = raw.replace(/^all:/, '');
    const re = globToRegExp(pattern);
    const all = raw.startsWith('all:');
    const matched = (pkg.EmbedFiles ?? []).filter((file) => {
      if (!re) return false;
      if (re.test(file)) return true;
      // A directory the pattern names holds the file: without all:, not one whose path below that
      // directory has a name starting with . or _ (go:embed leaves those out).
      for (let dir = path.posix.dirname(file); dir !== '.'; dir = path.posix.dirname(dir)) {
        if (re.test(dir)) return all || !file.slice(dir.length + 1).split('/').some((name) => name.startsWith('.') || name.startsWith('_'));
      }
      return false;
    });
    patterns[raw] = matched;
    for (const file of matched) files[file] = replace(path.join(pkg.Dir, file));
  }
  return { Patterns: patterns, Files: files };
}

/** The standard library's archive for an import path, unpacked into the cache (once). */
function stdArchive(cache, importPath) {
  const target = path.join(cache, `${importPath}.a`);
  if (!fs.existsSync(target)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, zlib.gunzipSync(fs.readFileSync(path.join(STD, `${importPath}.a.gz`))));
    fs.renameSync(temporary, target);
  }
  return target;
}

function fail(message) {
  process.stderr.write(message.endsWith('\n') ? message : `${message}\n`);
  return 1;
}

function build(args) {
  const { flags, targets, error } = parseBuild(args);
  if (error) return fail(error);
  const env = toolEnv();
  const goos = env.GOOS || 'wasip1';
  const goarch = env.GOARCH || 'wasm';
  if (goos !== 'wasip1' || goarch !== 'wasm') return fail(`go build: this toolchain builds for wasip1/wasm only, not ${goos}/${goarch}`);
  if (env.CGO_ENABLED === '1') return fail('go build: cgo is not supported');
  for (const name of flags.keys()) {
    if (!['o', 'overlay', 'tags', 'mod', 'modfile', 'buildvcs', 'trimpath', 'asmflags', 'gcflags', 'ldflags', 'v', 'a', 'x'].includes(name)) {
      return fail(`go build: flag -${name} is not supported by this toolchain`);
    }
  }
  const trimpath = flags.get('trimpath')?.at(-1) === 'true';
  const listArgs = ['list', '-deps', '-e', '-json=ImportPath,Name,Dir,GoFiles,CgoFiles,SFiles,EmbedPatterns,EmbedFiles,ImportMap,Standard,Module,Error,DepsErrors,Match'];
  for (const [name, values] of flags) if (LIST_FLAGS.has(name)) for (const value of values) listArgs.push(`-${name}=${value}`);
  listArgs.push(...(targets.length ? targets : ['.']));
  const listed = run('go', listArgs, { env: { ...env, GOOS: goos, GOARCH: goarch, CGO_ENABLED: '0' }, capture: 'stdout' });
  if (listed.code !== 0) return listed.code;
  const packages = parseObjects(listed.output);

  // Errors as go build reports them: under the package's import path.
  const errors = [];
  for (const pkg of packages) {
    if (pkg.Error) errors.push(`# ${pkg.ImportPath}\n${pkg.Error.Err}`);
    if (!pkg.Standard && pkg.CgoFiles?.length) errors.push(`# ${pkg.ImportPath}\ncgo is not supported by this toolchain`);
    if (!pkg.Standard && pkg.SFiles?.length) errors.push(`# ${pkg.ImportPath}\nassembly is not supported by this toolchain`);
  }
  if (errors.length) return fail(errors.join('\n'));
  const mains = packages.filter((pkg) => pkg.Match?.length && pkg.Name === 'main');
  if (mains.length !== 1) return fail(mains.length ? 'go build: one main package at a time' : 'go build: no main package to build');
  const main = mains[0];

  // The overlay's paths, absolute (go resolves relative ones against the working directory); an empty
  // replacement deletes a file, which go list has left out.
  const overlay = new Map();
  if (flags.has('overlay')) {
    for (const [from, to] of Object.entries(JSON.parse(fs.readFileSync(flags.get('overlay').at(-1), 'utf8')).Replace ?? {})) overlay.set(path.resolve(from), to ? path.resolve(to) : '');
  }
  const replace = (file) => overlay.get(file) || file;
  const cache = path.join(env.GOCACHE, 'go-wasi', readVersion(), 'wasip1_wasm');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'go-wasi-build-'));
  try {
    // The standard library's packages with an archive (not unsafe, which the compiler provides).
    const std = new Set(fs.readFileSync(path.join(STD, 'std.txt'), 'utf8').split('\n').filter(Boolean));
    const archives = new Map();
    for (const pkg of packages) if (pkg.Standard && std.has(pkg.ImportPath)) archives.set(pkg.ImportPath, stdArchive(cache, pkg.ImportPath));
    const importcfg = (pkg) => {
      const lines = [];
      for (const [from, to] of Object.entries(pkg?.ImportMap ?? {})) lines.push(`importmap ${from}=${to}`);
      for (const [importPath, archive] of archives) lines.push(`packagefile ${importPath}=${archive}`);
      return `${lines.join('\n')}\n`;
    };
    let n = 0;
    for (const pkg of packages) {
      if (pkg.Standard) continue;
      const dir = path.join(work, `b${String(++n).padStart(3, '0')}`);
      fs.mkdirSync(dir);
      const archive = path.join(dir, '_pkg_.a');
      fs.writeFileSync(path.join(dir, 'importcfg'), importcfg(pkg));
      const compileArgs = ['-o', archive, '-p', pkg === main ? 'main' : pkg.ImportPath, '-complete', '-nolocalimports', '-importcfg', path.join(dir, 'importcfg'), '-pack'];
      if (pkg.Module?.GoVersion) compileArgs.push(`-lang=go${pkg.Module.GoVersion.split('.').slice(0, 2).join('.')}`);
      // Source file names as the compiler records them: a file from the overlay under its own name,
      // and with -trimpath, the package's directory as its import path.
      const shown = trimpath ? (pkg.Module ? path.posix.join(pkg.Module.Path, path.relative(pkg.Module.Dir, pkg.Dir).split(path.sep).join('/')) : pkg.ImportPath) : pkg.Dir;
      // The compiler applies the first rewrite that matches, so replaced
      // files come before the package directory (as go build orders them).
      const rewrites = [];
      for (const file of pkg.GoFiles) if (replace(path.join(pkg.Dir, file)) !== path.join(pkg.Dir, file)) rewrites.push(`${replace(path.join(pkg.Dir, file))}=>${trimpath ? path.posix.join(shown, file) : path.join(pkg.Dir, file)}`);
      if (trimpath) rewrites.push(`${pkg.Dir}=>${shown}`);
      if (rewrites.length) compileArgs.push('-trimpath', rewrites.join(';'));
      if (pkg.EmbedPatterns?.length) {
        fs.writeFileSync(path.join(dir, 'embedcfg'), JSON.stringify(embedConfig(pkg, replace)));
        compileArgs.push('-embedcfg', path.join(dir, 'embedcfg'));
      }
      compileArgs.push(...packageFlags(flags.get('gcflags') ?? [], pkg));
      compileArgs.push('--', ...pkg.GoFiles.map((file) => replace(path.join(pkg.Dir, file))));
      const compiled = run('compile', compileArgs, { env, capture: 'all' });
      report(pkg.ImportPath, pkg.Dir, compiled.output);
      if (compiled.code !== 0) return 1;
      archives.set(pkg.ImportPath, archive);
    }
    const output = flags.get('o')?.at(-1) ?? path.basename(main.Dir === process.cwd() || !main.Dir ? 'main' : main.Dir);
    const linkcfg = path.join(work, 'importcfg.link');
    fs.writeFileSync(linkcfg, importcfg(null));
    const linkArgs = ['-o', path.resolve(output), '-importcfg', linkcfg, '-buildmode=exe', '-s'];
    // The last -ldflags for the main package, as go build takes it.
    linkArgs.push(...packageFlags(flags.get('ldflags') ?? [], main));
    linkArgs.push(archives.get(main.ImportPath));
    const linked = run('link', linkArgs, { env, capture: 'all' });
    report(main.ImportPath, null, linked.output);
    if (linked.code !== 0) return 1;
    return 0;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'build') return build(rest);
  return run('go', argv).code;
}

if (require.main === module) {
  process.removeAllListeners('warning');
  process.on('warning', (warning) => {
    if (warning.name !== 'ExperimentalWarning') process.stderr.write(`${warning.stack ?? warning}\n`);
  });
  process.exitCode = main(process.argv.slice(2));
} else {
  module.exports = { parseBuild, globToRegExp, embedConfig, run };
}
