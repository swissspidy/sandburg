// Tests a built package under Node.js: `next dev --turbopack` on fixtures/next-app-router, at the
// Next.js release the package is for (no next.config.ts settings), with the package's bindings serves its
// page and its route handler, and recompiles the page after an edit. Then, with experimental.goRoutes, a
// Go route handler: Turbopack runs Go (from PATH, 1.24 or newer) and the executable it builds through the
// loader (host-exec.cjs).
// Usage: node smoke.mjs <package directory or tarball>
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const pkg = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: node smoke.mjs <package directory or tarball>');
const fixture = fileURLToPath(new URL('../../fixtures/next-app-router/', import.meta.url));
const app = mkdtempSync(join(tmpdir(), 'next-turbopack-wasi-'));
cpSync(fixture, app, { recursive: true, filter: (src) => !/[/\\](node_modules|\.next)$/.test(src) && !src.endsWith('.spec.ts') });
// The Next.js release the package was built for (its sandburg field), not the fixture's: a build for a
// new release is tested before the fixtures move to it, and a build of an older one after.
const manifest = statSync(pkg).isDirectory()
  ? readFileSync(join(pkg, 'package.json'), 'utf8')
  : execFileSync('tar', ['-xOzf', pkg, 'package/package.json'], { encoding: 'utf8' });
const next = JSON.parse(manifest).sandburg?.next;
if (!/^\d+\.\d+\.\d+$/.test(next ?? '')) throw new Error(`${pkg} names no Next.js release in its package.json's sandburg.next`);
execFileSync('npm', ['install', '--install-links', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', pkg, `next@${next}`], { cwd: app, stdio: 'inherit' });
console.log(`next ${next}`);

const port = 3000 + Math.floor(Math.random() * 1000);
let started = performance.now();
const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
let server;
let exited;
let log = '';
function start() {
  started = performance.now();
  server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--turbopack', '-p', String(port)], {
    cwd: app,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', NEXT_TEST_WASM: '', __INTERNAL_CUSTOM_TURBOPACK_BINDINGS: '@swissspidy/next-turbopack-wasi' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));
  exited = new Promise((r) => server.on('exit', (code) => r(code)));
}
async function stop() {
  server.kill();
  await Promise.race([exited, sleep(5000)]);
  server.kill('SIGKILL');
  await Promise.race([exited, sleep(5000)]);
}
start();

/** The body of the first answer to `path` that passes `ok`, before `deadline` (ms from now). */
async function until(path, ok, deadline = 240_000) {
  const end = Date.now() + deadline;
  let last = 'no answer';
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`next dev exited with ${server.exitCode}`);
    try {
      // Bounded by the deadline, the body's read included.
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(Math.max(1, end - Date.now())) });
      const body = await res.text();
      if (res.ok && ok(body)) return body;
      last = `HTTP ${res.status}: ${body.slice(0, 200)}`;
    } catch (e) {
      last = e.message;
    }
    await sleep(250);
  }
  throw new Error(`${path}: ${last}`);
}

try {
  await until('/api/greeting', (b) => JSON.parse(b).message === 'Keep the streak going!');
  console.log(`route handler: ${elapsed()}`);
  await until('/', (b) => b.includes('Habit tracker'));
  console.log(`page: ${elapsed()}`);
  if (/webpack-internal:/.test(await until('/', () => true))) throw new Error('webpack served the page, not Turbopack');
  const page = join(app, 'app/page.tsx');
  writeFileSync(page, readFileSync(page, 'utf8').replace('Habit tracker', 'Habit tracker (edited)'));
  await until('/', (b) => b.includes('Habit tracker (edited)'), 60_000);
  console.log(`after an edit: ${elapsed()}`);
  // Again, from the persistent cache, which Turbopack writes once it is idle for a moment: a build
  // directory with a CURRENT and a table, no commit under way (CURRENT.next), the same files for 2 s.
  const cache = join(app, '.next/dev/cache/turbopack');
  const look = () => {
    if (!existsSync(cache)) return null;
    for (const dir of readdirSync(cache)) {
      const files = readdirSync(join(cache, dir));
      if (files.includes('CURRENT') && !files.includes('CURRENT.next') && files.some((f) => f.endsWith('.sst'))) {
        return files.map((f) => { const st = statSync(join(cache, dir, f)); return `${f}:${st.size}:${st.mtimeMs}`; }).sort().join('\n');
      }
    }
    return null;
  };
  const end = Date.now() + 60_000;
  for (let last = null, since = Date.now(); ; await sleep(500)) {
    if (Date.now() > end) throw new Error('Turbopack committed no persistent cache');
    const now = look();
    if (now === null || now !== last) [last, since] = [now, Date.now()];
    else if (Date.now() - since >= 2000) break;
  }
  console.log(`cache written: ${elapsed()}`);
  await stop();
  start();
  await until('/', (b) => b.includes('Habit tracker (edited)'));
  console.log(`restarted, page: ${elapsed()}`);
  await stop();
  writeFileSync(join(app, 'banner-loader.cjs'), 'module.exports = function (source) { return `body { --smoke-loader-applied: 1; }\\n${source}`; };\n');
  writeFileSync(
    join(app, 'next.config.ts'),
    "export default { experimental: { goRoutes: true }, turbopack: { rules: { '*.css': { loaders: ['./banner-loader.cjs'], as: '*.css' } } } }\n",
  );
  writeFileSync(join(app, 'go.mod'), 'module example.com/smoke\n\ngo 1.24\n');
  mkdirSync(join(app, 'app/api/go'), { recursive: true });
  writeFileSync(
    join(app, 'app/api/go/route.go'),
    'package route\n\nimport (\n\t"fmt"\n\t"net/http"\n)\n\nfunc GET(w http.ResponseWriter, r *http.Request) { fmt.Fprintf(w, "hello from Go: %s", r.URL.Query().Get("name")) }\n',
  );
  start();
  await until('/api/go?name=smoke', (b) => b === 'hello from Go: smoke');
  console.log(`Go route: ${elapsed()}`);
  const loadedPage = await until('/', (b) => b.includes('Habit tracker (edited)'));
  const cssMatch = loadedPage.match(/href="(\/_next\/static\/chunks\/[^"]+\.css)"/);
  if (!cssMatch) throw new Error('no stylesheet link found on page with Turbopack loader rule');
  await until(cssMatch[1], (b) => b.includes('--smoke-loader-applied'));
  console.log(`Turbopack loader rule: ${elapsed()}`);
  console.log('ok');
} catch (e) {
  console.error(`${e.message}\n--- next dev\n${log}`);
  process.exitCode = 1;
} finally {
  await stop();
  rmSync(app, { recursive: true, force: true });
}
