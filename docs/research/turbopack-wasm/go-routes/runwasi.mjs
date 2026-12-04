// Runs a wasip1 program under node:wasi with the host's / preopened, and times it:
//   node runwasi.mjs <program.wasm> [args...]
// Each import is wrapped in a JavaScript function: unwrapped, Node 24.22 segfaults while the
// wasip1 Go linker runs (it gets through with the wrappers).
import { WASI } from 'node:wasi';
import { readFileSync } from 'node:fs';

const [file, ...args] = process.argv.slice(2);
const env = { GOROOT: process.env.GOROOT ?? '/usr/local/go', HOME: '/tmp', PWD: process.cwd(), GOCACHE: '/tmp/gocache-wasi', GOTOOLCHAIN: 'local', GOENV: 'off', GOPROXY: 'off' };
const wasi = new WASI({ version: 'preview1', args: [file, ...args], env, preopens: { '/': '/' }, returnOnExit: true });
const imports = wasi.getImportObject();
const preview1 = imports.wasi_snapshot_preview1;
for (const [name, f] of Object.entries(preview1)) preview1[name] = (...a) => f(...a);
const t0 = performance.now();
const module = await WebAssembly.compile(readFileSync(file));
const t1 = performance.now();
const code = wasi.start(await WebAssembly.instantiate(module, imports));
console.error(`${file}: compile ${(t1 - t0).toFixed(0)} ms, run ${(performance.now() - t1).toFixed(0)} ms, exit ${code}`);
process.exitCode = code;
