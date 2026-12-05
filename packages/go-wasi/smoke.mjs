// Tests a built package under Node.js, as Turbopack uses it for Next.js's Go routes: go version and
// go env, go mod edit -json, go list -deps -json with an overlay, and go build of a module (a package of
// its own, an embedded file, net/http) and of a lone file with GO111MODULE=off. The built programs run
// under Node.js's WASI.
// Usage: node smoke.mjs <package directory or tarball>
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';

const pkg = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: node smoke.mjs <package directory or tarball>');
const dir = mkdtempSync(join(tmpdir(), 'go-wasi-'));
const elapsed = (started) => `${((performance.now() - started) / 1000).toFixed(1)} s`;

/** Runs the package's go: its stdout. */
function go(args, env = {}) {
  const started = performance.now();
  const out = execFileSync(join(dir, 'node_modules/.bin/go'), args, { cwd: join(dir, 'app'), env: { ...process.env, ...env, GOCACHE: join(dir, 'cache') }, encoding: 'utf8' });
  console.log(`go ${args[0]}: ${elapsed(started)}`);
  return out;
}

/** Runs a wasip1 program under Node.js's WASI: its stdout. */
function runWasm(file, args = []) {
  const runner = `
    const { WASI } = require('node:wasi');
    const wasi = new WASI({ version: 'preview1', args: process.argv.slice(1), env: {}, preopens: { '/': '/' }, returnOnExit: true });
    const instance = new WebAssembly.Instance(new WebAssembly.Module(require('node:fs').readFileSync(process.argv[1])), wasi.getImportObject());
    process.exitCode = wasi.start(instance);
  `;
  return execFileSync(process.execPath, ['--no-warnings', '-e', runner, file, ...args], { encoding: 'utf8' });
}

try {
  writeFileSync(join(dir, 'package.json'), '{"private":true}\n');
  execFileSync('npm', ['install', '--install-links', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', pkg], { cwd: dir, stdio: 'inherit' });
  mkdirSync(join(dir, 'app/greet'), { recursive: true });
  writeFileSync(join(dir, 'app/go.mod'), 'module example.com/smoke\n\ngo 1.24\n');
  writeFileSync(join(dir, 'app/greet/hello.txt'), 'hello\n');
  // A directory embedded twice: without all:, go:embed leaves out names starting with . or _.
  mkdirSync(join(dir, 'app/greet/assets'));
  writeFileSync(join(dir, 'app/greet/assets/shown.txt'), '');
  writeFileSync(join(dir, 'app/greet/assets/_hidden.txt'), '');
  writeFileSync(
    join(dir, 'app/greet/greet.go'),
    [
      'package greet',
      'import (',
      '\t"embed"',
      '\t"io/fs"',
      '\t"strings"',
      ')',
      '//go:embed hello.txt',
      'var hello string',
      '//go:embed assets',
      'var assets embed.FS',
      '//go:embed all:assets',
      'var allAssets embed.FS',
      'func count(f embed.FS) int { n, _ := fs.ReadDir(f, "assets"); return len(n) }',
      'func Hello(name string) string { return strings.TrimSpace(hello) + " " + name }',
      'func Assets() (int, int) { return count(assets), count(allAssets) }',
      '',
    ].join('\n'),
  );
  writeFileSync(
    join(dir, 'app/main.go'),
    [
      'package main',
      'import (',
      '\t"fmt"',
      '\t"net/http"',
      '\t"os"',
      '\t"runtime"',
      '\t"example.com/smoke/greet"',
      ')',
      'var message = "default"',
      // Generics: newer than the go1.17 that a -gcflags for greet alone asks for.
      'func first[T any](values ...T) T { return values[0] }',
      'func main() {',
      '\t_ = http.StatusOK',
      '\tshown, all := greet.Assets()',
      '\tfmt.Println(first(greet.Hello(os.Args[1])), runtime.GOOS, runtime.GOARCH, message, shown, all)',
      '}',
      '',
    ].join('\n'),
  );

  assert.match(go(['version']), /^go version go1\.\d+\.\d+ wasip1\/wasm\n$/);
  const env = JSON.parse(go(['env', '-json', 'GOROOT', 'GOVERSION', 'GOHOSTOS', 'GOHOSTARCH', 'GOEXE']));
  assert.equal(env.GOHOSTOS, 'wasip1');
  assert.equal(env.GOHOSTARCH, 'wasm');
  // What Turbopack fingerprints the toolchain by: GOROOT's src, pkg/include and pkg/tool.
  for (const dir of ['src', 'pkg/include', 'pkg/tool/wasip1_wasm']) assert.ok(existsSync(join(env.GOROOT, dir)), `GOROOT/${dir}`);
  assert.equal(JSON.parse(go(['mod', 'edit', '-json'])).Module.Path, 'example.com/smoke');

  // An overlay, as Turbopack gives one: a file that is only in the overlay (and a path relative to the
  // working directory, which go resolves).
  const extra = join(dir, 'extra.go');
  writeFileSync(extra, 'package greet\n\nfunc Bye() string { return "bye" }\n');
  writeFileSync(join(dir, 'overlay.json'), JSON.stringify({ Replace: { 'greet/bye.go': extra } }));
  const listed = go(['list', `-overlay=${join(dir, 'overlay.json')}`, '-deps', '-json=ImportPath,GoFiles,Standard', '-e', '-mod=readonly', '-buildvcs=false', '-trimpath', './greet']);
  assert.match(listed, /"bye\.go"/);

  go(['build', `-overlay=${join(dir, 'overlay.json')}`, '-mod=readonly', '-buildvcs=false', '-trimpath', '-o', join(dir, 'program'), '.']);
  assert.equal(runWasm(join(dir, 'program'), ['smoke']), 'hello smoke wasip1 wasm default 1 2\n');
  // A replacement inside the package's own directory still records the logical file name with -trimpath.
  mkdirSync(join(dir, 'app/where/.gen'), { recursive: true });
  writeFileSync(join(dir, 'app/where/.gen/main.go'), 'package main\n\nimport (\n\t"fmt"\n\t"runtime"\n)\n\nfunc main() {\n\t_, file, _, _ := runtime.Caller(0)\n\tfmt.Println(file)\n}\n');
  writeFileSync(join(dir, 'where.json'), JSON.stringify({ Replace: { 'where/main.go': join(dir, 'app/where/.gen/main.go') } }));
  go(['build', `-overlay=${join(dir, 'where.json')}`, '-trimpath', '-o', join(dir, 'where'), './where']);
  assert.equal(runWasm(join(dir, 'where')), 'example.com/smoke/where/main.go\n');
  // Quoted -ldflags, and -gcflags for one package (not main, which uses generics).
  go(['build', "-ldflags=-X 'main.message=hello world'", '-gcflags=example.com/smoke/greet=-lang=go1.17', '-o', join(dir, 'program'), '.']);
  assert.equal(runWasm(join(dir, 'program'), ['flags']), 'hello flags wasip1 wasm hello world 1 2\n');
  // A quote inside a field is part of it; a trailing /... matches the module's root package; spaces around a value go.
  go(['build', "-ldflags=example.com/smoke/...=-X main.message=don't", '-o', join(dir, 'program'), '.']);
  assert.equal(runWasm(join(dir, 'program'), ['flags']), "hello flags wasip1 wasm don't 1 2\n");
  go(['build', '-ldflags= -X main.message=spaced ', '-o', join(dir, 'program'), '.']);
  assert.equal(runWasm(join(dir, 'program'), ['flags']), 'hello flags wasip1 wasm spaced 1 2\n');
  assert.throws(() => go(['build', '-o']), (error) => error.status === 1 && /flag needs an argument: -o/.test(error.stderr));

  // A lone file outside any module, as Turbopack builds its analysis tool.
  writeFileSync(join(dir, 'tool.go'), 'package main\n\nimport (\n\t"encoding/json"\n\t"go/parser"\n\t"go/token"\n\t"os"\n)\n\nfunc main() {\n\tf, _ := parser.ParseFile(token.NewFileSet(), "x.go", "package x\\nfunc A() {}\\n", 0)\n\tjson.NewEncoder(os.Stdout).Encode(f.Name.Name)\n}\n');
  go(['build', '-trimpath', '-o', join(dir, 'tool'), join(dir, 'tool.go')], { GO111MODULE: 'off' });
  assert.equal(runWasm(join(dir, 'tool')), '"x"\n');

  // A build error is go's, with its exit code.
  writeFileSync(join(dir, 'app/broken.go'), 'package main\n\nfunc broken() { undefined() }\n');
  assert.throws(() => go(['build', '-o', join(dir, 'broken'), '.']), (error) => error.status === 1 && /undefined/.test(error.stderr));
  console.log('ok');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
