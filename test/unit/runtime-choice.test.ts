import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { adapterNames, getAdapter } from '../../src/adapters.ts';
import { loadProject } from '../../src/project.ts';
import type { Project } from '../../src/types.ts';

const fixture = (name: string) => fileURLToPath(new URL(`../../fixtures/${name}`, import.meta.url));

test('the node runtime is the only runtime', () => {
  assert.deepEqual(adapterNames, ['node']);
  assert.throws(() => getAdapter('esbuild'), /unknown runtime "esbuild"/);
});

test('every fixture can be started on the node runtime', async () => {
  const names = ['vite-react-counter', 'svelte-vite', 'vue-express-sqlite', 'react-express-split', 'vite-socketio-chat', 'angular-tasks', 'angular-zone', 'next-app-router', 'node-express', 'sveltekit-app', 'astro-app', 'nuxt-app', 'react-router-app', 'solid-start-app'];
  for (const name of names) assert.deepEqual(getAdapter('node').probe(await loadProject(fixture(name))), { verdict: 'supported' }, name);
});

test('a project with nothing to start is unsupported', () => {
  const project = { name: 'lib', path: '/x', files: { 'package.json': '{"name":"lib"}' }, packageJson: { name: 'lib' }, framework: 'unknown' } as unknown as Project;
  const probe = getAdapter('node').probe(project);
  assert.equal(probe.verdict, 'unsupported');
});

test('a Next.js app with a Go handler is unsupported, before anything is installed', () => {
  const next = (files: Record<string, string>, app?: string) =>
    ({ name: 'web', path: '/x', files: { 'package.json': '{"dependencies":{"next":"16.5.0"}}', ...files }, packageJson: { dependencies: { next: '16.5.0' } }, framework: 'next', app }) as unknown as Project;
  const reason = (p: Project) => {
    const probe = getAdapter('node').probe(p);
    return probe.verdict === 'unsupported' ? probe.reason : null;
  };
  const goRoutes = { 'next.config.ts': 'export default { experimental: { goRoutes: true } };' };
  assert.match(reason(next({ ...goRoutes, 'app/api/hello/route.go': 'package main' }))!, /^app\/api\/hello\/route\.go: Next\.js handlers written in Go/);
  assert.match(reason(next({ ...goRoutes, 'src/app/route.go': 'package main' }))!, /^src\/app\/route\.go:/);
  // An app that lists Go's WebAssembly build runs its Go handlers with it (TURBOPACK_GO).
  const withGo = (dev: Record<string, string>) =>
    ({ name: 'web', path: '/x', files: { 'package.json': JSON.stringify({ dependencies: { next: '16.5.0' }, devDependencies: dev }), ...goRoutes, 'app/api/go/route.go': 'package route' }, packageJson: { dependencies: { next: '16.5.0' }, devDependencies: dev }, framework: 'next' }) as unknown as Project;
  assert.equal(reason(withGo({ '@swissspidy/go-wasi': '1.24.7-sandburg.1' })), null);
  assert.match(reason(withGo({ 'go-wasi': '1.0.0' }))!, /^app\/api\/go\/route\.go:/);
  // ...through Turbopack: with next dev --webpack, go-wasi has no way in.
  const webpackGo = { name: 'web', path: '/x', files: { 'package.json': JSON.stringify({ scripts: { dev: 'next dev --webpack' }, dependencies: { next: '16.5.0' }, devDependencies: { '@swissspidy/go-wasi': '1.24.7-sandburg.1' } }), ...goRoutes, 'app/api/go/route.go': 'package route' }, packageJson: {}, framework: 'next' } as unknown as Project;
  assert.match(reason(webpackGo)!, /^app\/api\/go\/route\.go: .*--webpack/);
  // Only with experimental.goRoutes: without it, Next.js builds neither route.go nor proxy.go.
  assert.match(reason(next({ ...goRoutes, 'proxy.go': 'package main' }))!, /^proxy\.go:/);
  assert.equal(reason(next({ 'app/api/route.go': 'package main' })), null);
  assert.equal(reason(next({ 'proxy.go': 'package main' })), null);
  assert.equal(reason(next({ 'next.config.ts': 'export default { experimental: { goRoutes: false } };', 'proxy.go': 'package main' })), null);
  // A setting in a comment is not set.
  assert.equal(reason(next({ 'next.config.ts': 'export default { experimental: { goRoutes: false } };\n// goRoutes: true\n/* goRoutes: true */', 'proxy.go': '' })), null);
  assert.match(reason(next({ 'next.config.js': 'module.exports = { images: { remotePatterns: [new URL("https://x.test/a")] }, experimental: { goRoutes: true } };', 'proxy.go': '' }))!, /^proxy\.go:/);
  // A comment right after a colon is a comment; a `//` inside a string is not one.
  assert.equal(reason(next({ 'next.config.mjs': 'export default { experimental:// goRoutes: true\n { goRoutes: false } };', 'proxy.go': '' })), null);
  assert.match(reason(next({ 'next.config.mjs': 'export default { images: { remotePatterns: [new URL("https://x.test/a//b")] }, experimental: { goRoutes: true } };', 'proxy.go': '' }))!, /^proxy\.go:/);
  // A quoted key is still the setting.
  assert.match(reason(next({ 'next.config.js': 'module.exports = { experimental: { "goRoutes": true } };', 'proxy.go': '' }))!, /^proxy\.go:/);
  assert.match(reason(next({ 'next.config.js': "module.exports = { experimental: { 'goRoutes' : true } };", 'proxy.go': '' }))!, /^proxy\.go:/);
  // A value that is not `false` (a variable) counts as on.
  assert.match(reason(next({ 'next.config.mjs': 'const on = true;\nexport default { experimental: { goRoutes: on } };', 'proxy.go': '' }))!, /^proxy\.go:/);
  // ...as does a shorthand property, which names such a variable.
  assert.match(reason(next({ 'next.config.mjs': 'const goRoutes = true;\nexport default { experimental: { goRoutes } };', 'proxy.go': '' }))!, /^proxy\.go:/);
  assert.match(reason(next({ 'next.config.mjs': 'const goRoutes = true;\nexport default { experimental: { goRoutes, ppr: true } };', 'app/route.go': '' }))!, /^app\/route\.go:/);
  assert.equal(reason(next({ 'next.config.mjs': "import { goRoutes } from './flags.mjs';\nconst { goRoutes, ppr } = flags;\nexport default { experimental: { goRoutes: false }, env: { FLAG: String(goRoutes) } };", 'proxy.go': '' })), null);
  assert.equal(reason(next({ 'next.config.mjs': 'const goRoutes = false;\nexport default { experimental: { ppr: [0, goRoutes, 1].length > 0, goRoutes: false } };', 'proxy.go': '' })), null);
  // Nor is the setting's text inside a string.
  assert.equal(reason(next({ 'next.config.mjs': 'export default { env: { NOTE: "goRoutes: true" } };', 'proxy.go': '' })), null);
  assert.match(reason(next({ 'apps/web/next.config.mjs': 'export default { experimental: { goRoutes: true } }', 'apps/web/proxy.go': '' }, 'apps/web'))!, /^apps\/web\/proxy\.go:/);
  assert.match(reason(next({ 'apps/web/next.config.mjs': 'export default { experimental: { goRoutes: true } }', 'apps/web/app/x/route.go': 'package main' }, 'apps/web'))!, /^apps\/web\/app\/x\/route\.go:/);
  // Go elsewhere is not a handler: a helper package, another workspace package, a proxy.go not at the convention level.
  assert.equal(reason(next({ ...goRoutes, 'app/page.tsx': '', 'lib/route.go': 'package lib', 'tools/proxy.go': 'package main', 'app/x/proxy.go': '' })), null);
  assert.equal(reason(next({ 'apps/web/next.config.mjs': 'export default { experimental: { goRoutes: true } }', 'apps/api/app/route.go': 'package main' }, 'apps/web')), null);
  // Only the app directory Next.js uses: app/ before src/app/, and proxy.go at its level.
  assert.equal(reason(next({ ...goRoutes, 'app/page.tsx': '', 'src/app/api/route.go': 'package main', 'src/proxy.go': 'package main' })), null);
  assert.match(reason(next({ ...goRoutes, 'src/app/page.tsx': '', 'src/proxy.go': 'package main' }))!, /^src\/proxy\.go:/);
  assert.equal(reason(next({ ...goRoutes, 'src/app/page.tsx': '', 'proxy.go': 'package main' })), null);
  // Before Next.js 16.5, route.go is no route (not a page extension); a version that cannot be told counts.
  assert.equal(reason(next({ 'package.json': '{"dependencies":{"next":"^15.3.0"}}', ...goRoutes, 'app/api/route.go': 'package main' })), null);
  assert.equal(reason(next({ 'package.json': '{"devDependencies":{"next":"16.4.2"}}', ...goRoutes, 'app/api/route.go': 'package main' })), null);
  assert.match(reason(next({ 'package.json': '{"dependencies":{"next":"^16.5.1"}}', ...goRoutes, 'app/api/route.go': 'package main' }))!, /^app\/api\/route\.go:/);
  assert.match(reason(next({ 'package.json': '{"dependencies":{"next":"canary"}}', ...goRoutes, 'app/api/route.go': 'package main' }))!, /^app\/api\/route\.go:/);
  // Private folders (_name) are not routes.
  assert.equal(reason(next({ ...goRoutes, 'app/_examples/route.go': 'package main', 'app/api/_lib/x/route.go': '' })), null);
  assert.match(reason(next({ ...goRoutes, 'app/(group)/api/route.go': 'package main' }))!, /^app\/\(group\)\/api\/route\.go:/);
});

test('a Go handler outside a Next.js app is not the Next.js check', () => {
  const project = { name: 'v', path: '/x', files: { 'package.json': '{"scripts":{"dev":"vite"}}', 'app/route.go': '' }, packageJson: { scripts: { dev: 'vite' } }, framework: 'vite' } as unknown as Project;
  assert.deepEqual(getAdapter('node').probe(project), { verdict: 'supported' });
});
