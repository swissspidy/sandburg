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
  writeFileSync(
    join(dir, 'app/greet/greet.go'),
    'package greet\n\nimport (\n\t_ "embed"\n\t"strings"\n)\n\n//go:embed hello.txt\nvar hello string\n\nfunc Hello(name string) string { return strings.TrimSpace(hello) + " " + name }\n',
  );
  writeFileSync(
    join(dir, 'app/main.go'),
    'package main\n\nimport (\n\t"fmt"\n\t"net/http"\n\t"os"\n\t"runtime"\n\n\t"example.com/smoke/greet"\n)\n\nfunc main() {\n\t_ = http.StatusOK\n\tfmt.Println(greet.Hello(os.Args[1]), runtime.GOOS, runtime.GOARCH)\n}\n',
  );

  assert.match(go(['version']), /^go version go1\.\d+\.\d+ wasip1\/wasm\n$/);
  const env = JSON.parse(go(['env', '-json', 'GOROOT', 'GOVERSION', 'GOHOSTOS', 'GOHOSTARCH', 'GOEXE']));
  assert.equal(env.GOHOSTOS, 'wasip1');
  assert.equal(env.GOHOSTARCH, 'wasm');
  // What Turbopack fingerprints the toolchain by: GOROOT's src, pkg/include and pkg/tool.
  for (const dir of ['src', 'pkg/include', 'pkg/tool/wasip1_wasm']) assert.ok(existsSync(join(env.GOROOT, dir)), `GOROOT/${dir}`);
  assert.equal(JSON.parse(go(['mod', 'edit', '-json'])).Module.Path, 'example.com/smoke');

  // An overlay, as Turbopack gives one: a file that is only in the overlay.
  const extra = join(dir, 'extra.go');
  writeFileSync(extra, 'package greet\n\nfunc Bye() string { return "bye" }\n');
  writeFileSync(join(dir, 'overlay.json'), JSON.stringify({ Replace: { [join(dir, 'app/greet/bye.go')]: extra } }));
  const listed = go(['list', `-overlay=${join(dir, 'overlay.json')}`, '-deps', '-json=ImportPath,GoFiles,Standard', '-e', '-mod=readonly', '-buildvcs=false', '-trimpath', './greet']);
  assert.match(listed, /"bye\.go"/);

  go(['build', `-overlay=${join(dir, 'overlay.json')}`, '-mod=readonly', '-buildvcs=false', '-trimpath', '-o', join(dir, 'program'), '.']);
  assert.equal(runWasm(join(dir, 'program'), ['smoke']), 'hello smoke wasip1 wasm\n');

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
