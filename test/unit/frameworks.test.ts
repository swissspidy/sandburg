import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { detectFramework, FRAMEWORKS, GO_WASI, NEXT_TURBOPACK_WASI } from '../../src/framework.ts';
import type { Framework } from '../../src/types.ts';

// The framework table (src/framework.ts) is the one place a framework is added; these keep the
// rest in step with it. The Framework union in types.ts is checked by the table's type
// (a Record over it): a name in one and not the other does not compile.

test("result-schema.json's framework enum is the table's frameworks and 'unknown'", () => {
  const schema = JSON.parse(readFileSync('src/result-schema.json', 'utf8')) as { properties: { project: { properties: { framework: { enum: string[] } } } } };
  assert.deepEqual(schema.properties.project.properties.framework.enum.sort(), [...Object.keys(FRAMEWORKS), 'unknown'].sort());
});

test('detection: the table in order, frameworks built on Vite before Vite', () => {
  const vite = { vite: '7' };
  const cases: [Framework, Record<string, string>, Record<string, string>, boolean?][] = [
    ['next', { next: '16', react: '19' }, {}],
    ['next', {}, { 'next.config.mjs': '' }],
    ['angular', { '@angular/core': '20', ...vite }, {}],
    ['angular', {}, { 'angular.json': '{}' }],
    ['sveltekit', { '@sveltejs/kit': '2', ...vite, astro: '5' }, {}],
    ['astro', { astro: '5', ...vite }, {}],
    ['astro', {}, { 'astro.config.ts': '' }],
    ['nuxt', { nuxt: '4', ...vite }, {}],
    ['nuxt', {}, { 'nuxt.config.ts': '' }],
    ['solid-start', { '@solidjs/start': '1', ...vite }, {}],
    ['react-router', { '@react-router/dev': '7', ...vite }, {}],
    ['vite', vite, {}],
    ['vite', {}, { 'vite.config.cts': '' }],
    ['static', {}, { 'index.html': '' }, true],
    ['unknown', {}, { 'index.html': '' }],
    ['unknown', { express: '5' }, { 'server.js': '' }],
  ];
  for (const [expected, deps, files, noPackage] of cases) {
    assert.equal(detectFramework(files, noPackage ? null : { devDependencies: deps }), expected, `${JSON.stringify(deps)} ${JSON.stringify(files)}`);
  }
});

test('every framework the Docker reference starts has a dev server command line', () => {
  for (const [name, info] of Object.entries(FRAMEWORKS)) {
    if (!info.reference) continue;
    assert.ok(info.reference.listen('127.0.0.1', 4000).includes('4000'), name);
    assert.match(info.reference.script({ scripts: { dev: 'x' } }), /^(dev|start)$/, name);
  }
});

// What the table derives, pinned: an edit of the table that changes which paths a thread's snapshot
// leaves out, which writes count as the install changing, or what a run's caches and environment
// are, fails here first.
test("the paths and values derived from the table: threads' patterns, dev caches, DEV_ENV", async () => {
  const { CACHE_IN_NODE_MODULES, SNAPSHOT_SKIP, WRITTEN_DIRS } = await import('../../src/node-runtime/threads.ts');
  const { DEV_CACHE_DIRS } = await import('../../src/adapters/node/dev-cache.ts');
  const { DEV_ENV } = await import('../../src/adapters/node/scripts.ts');
  const inNodeModulesCache = ['/app/node_modules/.vite/deps/a.js', '/app/node_modules/.cache/x', '/app/node_modules/.tmp/y', '/app/node_modules/.astro/z', '/app/node_modules/.svelte-kit/w', '/app/node_modules/.vite-temp/v'];
  const notInNodeModulesCache = ['/app/node_modules/react/index.js', '/app/node_modules/.bin/vite', '/app/node_modules/.next/x', '/app/.vite/x'];
  for (const p of inNodeModulesCache) assert.ok(CACHE_IN_NODE_MODULES.test(p), p);
  for (const p of notInNodeModulesCache) assert.ok(!CACHE_IN_NODE_MODULES.test(p), p);
  const skipped = ['/app/node_modules', '/app/node_modules/x/y.js', '/app/.git/HEAD', '/app/.next/server/a.js', '/app/.angular/cache/x', '/app/.nuxt/x', '/app/.output/x', '/app/.svelte-kit/x', '/app/.astro/x', '/app/.vinxi/x', '/app/.turbo/x', '/app/.cache/x', '/app/client/.next'];
  const kept = ['/app/src/next.js', '/app/.nextx/a', '/app/.vite/x', '/app/node_modulesx/a', '/app/.github/workflows/ci.yml', '/app/package.json'];
  for (const p of skipped) assert.ok(SNAPSHOT_SKIP.test(p), p);
  for (const p of kept) assert.ok(!SNAPSHOT_SKIP.test(p), p);
  const written = ['/app/node_modules/.vite/deps/a.js', '/app/node_modules/.cache', '/app/node_modules/.tmp/a', '/app/.next/cache/x', '/app/.angular/cache', '/app/.nuxt/a', '/app/.output/a', '/app/.svelte-kit/a', '/app/.astro/a', '/app/.vinxi/a', '/app/.turbo/a', '/app/.cache/a'];
  const notWritten = ['/app/node_modules/react/index.js', '/app/node_modules/.vite-temp/a', '/app/node_modules', '/app/.git/HEAD', '/app/src/a.ts'];
  for (const p of written) assert.ok(WRITTEN_DIRS.test(p), p);
  for (const p of notWritten) assert.ok(!WRITTEN_DIRS.test(p), p);
  assert.deepEqual([...DEV_CACHE_DIRS].sort(), ['.angular/cache', 'node_modules/.cache/jiti', 'node_modules/.cache/vite', 'node_modules/.vite']);
  assert.deepEqual(
    Object.fromEntries(Object.entries(DEV_ENV).sort(([a], [b]) => a.localeCompare(b))),
    { ASTRO_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1', NEXT_TELEMETRY_DISABLED: '1', NG_CLI_ANALYTICS: 'false', NO_UPDATE_NOTIFIER: '1', NUXT_TELEMETRY_DISABLED: '1' },
  );
});

test("the Docker reference's probe names the frameworks it starts, from the table", async () => {
  const { dockerReference } = await import('../../src/reference/docker.ts');
  const run = dockerReference()();
  const verdict = run.probe({ name: 'x', path: '/x', files: {}, packageJson: { scripts: { dev: 'astro dev' } }, framework: 'astro' } as unknown as Parameters<typeof run.probe>[0]);
  assert.deepEqual(verdict, { verdict: 'unsupported', reason: 'the Docker reference runs Next.js, Angular and Vite dev servers, not "astro"' });
});

test("SvelteKit: an empty .svelte-kit/tsconfig.json beside a config that extends it and has none (#202)", () => {
  const stubs = FRAMEWORKS.sveltekit.node!.mountFiles!;
  const extending = '{\n  // the template\'s\n  "extends": "./.svelte-kit/tsconfig.json",\n  "compilerOptions": { "strict": true }\n}\n';
  assert.deepEqual(stubs({ 'tsconfig.json': extending, 'package.json': '{}' }), { '.svelte-kit/tsconfig.json': '{}\n' });
  assert.deepEqual(stubs({ 'jsconfig.json': '{ "extends": ".svelte-kit/tsconfig.json" }' }), { '.svelte-kit/tsconfig.json': '{}\n' });
  assert.deepEqual(stubs({ 'apps/web/tsconfig.json': extending }), { 'apps/web/.svelte-kit/tsconfig.json': '{}\n' });
  // The project's own, a config that does not extend it, and packages' configs are left as they are.
  assert.deepEqual(stubs({ 'tsconfig.json': extending, '.svelte-kit/tsconfig.json': '{ "compilerOptions": {} }' }), {});
  assert.deepEqual(stubs({ 'tsconfig.json': '{ "compilerOptions": { "strict": true } }' }), {});
  assert.deepEqual(stubs({ 'node_modules/x/tsconfig.json': extending }), {});
});

test("Next.js: Turbopack's WebAssembly build when the install has it, as Next.js 16 defaults to; else webpack on SWC's", () => {
  const env = FRAMEWORKS.next.node!.env!;
  const webpack = { NEXT_TEST_WASM: '1', __NEXT_NODE_NATIVE_TS_LOADER_ENABLED: 'true' };
  const turbopack = { NEXT_TEST_WASM: '', __INTERNAL_CUSTOM_TURBOPACK_BINDINGS: NEXT_TURBOPACK_WASI, NEXT_TURBOPACK_WASI_FS: 'main', __NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN: '1', __NEXT_NODE_NATIVE_TS_LOADER_ENABLED: 'true' };
  const app = { dependencies: { next: '16.5.0' }, scripts: { dev: 'next dev' } };
  // No build for its next (none published, or offline): webpack.
  assert.deepEqual(env(app, { 'node_modules/next/package.json': 1 }), webpack);
  assert.deepEqual(env(null, {}), webpack);
  // The install added one inside next, or the app lists one itself.
  assert.deepEqual(env(app, { [`node_modules/next/node_modules/${NEXT_TURBOPACK_WASI}/package.json`]: 1 }), turbopack);
  assert.deepEqual(env({ ...app, devDependencies: { [NEXT_TURBOPACK_WASI]: '16.5.0-sandburg.3' } }, { [`node_modules/${NEXT_TURBOPACK_WASI}/package.json`]: 1 }), turbopack);
  // `next dev --webpack`: webpack, as in Next.js.
  const nested = { [`node_modules/next/node_modules/${NEXT_TURBOPACK_WASI}/package.json`]: 1 };
  assert.deepEqual(env({ ...app, scripts: { dev: 'next dev --webpack -p 3000' } }, nested), webpack);
  // Also in a script the dev script runs, or the start script without a dev script.
  assert.deepEqual(env({ ...app, scripts: { dev: 'npm run dev:webpack', 'dev:webpack': 'next dev --webpack' } }, nested), webpack);
  assert.deepEqual(env({ ...app, scripts: { dev: 'pnpm env:check && pnpm next:dev', 'env:check': 'node check.js', 'next:dev': 'yarn run go', go: 'next dev --webpack' } }, nested), webpack);
  assert.deepEqual(env({ ...app, scripts: { start: 'next dev --webpack' } }, nested), webpack);
  // A script that runs itself is read once; one that runs a plain next dev stays on Turbopack.
  assert.deepEqual(env({ ...app, scripts: { dev: 'npm run dev', build: 'next build --webpack' } }, nested), turbopack);
  assert.deepEqual(env({ ...app, scripts: { dev: 'npm run serve', serve: 'next dev' } }, nested), turbopack);
  // Go handlers: Turbopack runs Go's WebAssembly build when the app installed it (and Turbopack runs).
  const go = { [`node_modules/${GO_WASI}/package.json`]: 1 };
  assert.deepEqual(env(app, { ...nested, ...go }), { ...turbopack, TURBOPACK_GO: `/app/node_modules/${GO_WASI}/go.cjs` });
  assert.deepEqual(env(app, go), webpack);
});
