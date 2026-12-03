// Tests a built package under Node.js: `next dev --turbopack` on fixtures/next-app-router with the
// package's bindings serves its page and its route handler, and recompiles the page after an edit.
// Usage: node smoke.mjs <package directory or tarball>
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const pkg = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('usage: node smoke.mjs <package directory or tarball>');
const fixture = new URL('../../fixtures/next-app-router/', import.meta.url).pathname;
const app = mkdtempSync(join(tmpdir(), 'next-turbopack-wasi-'));
cpSync(fixture, app, { recursive: true, filter: (src) => !/[/\\](node_modules|\.next)$/.test(src) && !src.endsWith('.spec.ts') });
writeFileSync(join(app, 'next.config.ts'), `export default {
  experimental: { turbopackPluginRuntimeStrategy: 'forceWorkerThreads', turbopackFileSystemCacheForDev: false },
  watchOptions: { pollIntervalMs: 300 },
};
`);
execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error', pkg], { cwd: app, stdio: 'inherit' });

const port = 3000 + Math.floor(Math.random() * 1000);
const started = performance.now();
const elapsed = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
const server = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'dev', '--turbopack', '-p', String(port)], {
  cwd: app,
  env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', NEXT_TEST_WASM: '', __INTERNAL_CUSTOM_TURBOPACK_BINDINGS: 'sandburg-next-turbopack-wasi', TURBO_TASKS_AVAILABLE_PARALLELISM: '4' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => (log += d));
server.stderr.on('data', (d) => (log += d));
const exited = new Promise((r) => server.on('exit', (code) => r(code)));

/** The body of the first answer to `path` that passes `ok`, before `deadline` (ms from now). */
async function until(path, ok, deadline = 240_000) {
  const end = Date.now() + deadline;
  let last = 'no answer';
  while (Date.now() < end) {
    if (server.exitCode !== null) throw new Error(`next dev exited with ${server.exitCode}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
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
  console.log('ok');
} catch (e) {
  console.error(`${e.message}\n--- next dev\n${log}`);
  process.exitCode = 1;
} finally {
  server.kill();
  await Promise.race([exited, sleep(5000)]);
  server.kill('SIGKILL');
  rmSync(app, { recursive: true, force: true });
}
