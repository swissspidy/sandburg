import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectFramework, loadProject, projectFromFiles } from '../../src/project.ts';
import { linkedBin, subProject } from '../../src/adapters/node/plan.ts';
import { planOf } from '../../src/adapters/node/local-packages.ts';
import { expandScript } from '../../src/adapters/node/scripts.ts';
import { tempDir } from './temp-dir.ts';

const fixture = fileURLToPath(new URL('../../fixtures/vite-react-counter', import.meta.url));

test('loads a directory, skipping check files', async () => {
  const project = await loadProject(fixture);
  assert.equal(project.name, 'vite-react-counter');
  assert.equal(project.framework, 'vite');
  assert.ok('src/App.tsx' in project.files);
  assert.ok(!('checks.spec.ts' in project.files));
  assert.match(project.snapshotId, /^[0-9a-f]{64}$/);
});

test('detects frameworks', () => {
  assert.equal(detectFramework({}, { dependencies: { next: '15' } }), 'next');
  assert.equal(detectFramework({ 'vite.config.js': '' }, {}), 'vite');
  assert.equal(detectFramework({ 'index.html': '' }, null), 'static');
  assert.equal(detectFramework({}, {}), 'unknown');
});

test('content hash is stable and content-sensitive', () => {
  const a = projectFromFiles({ 'index.html': 'a', 'b.js': 'b' }, { name: 'x', path: 'x' });
  const b = projectFromFiles({ 'b.js': 'b', 'index.html': 'a' }, { name: 'x', path: 'x' });
  const c = projectFromFiles({ 'b.js': 'c', 'index.html': 'a' }, { name: 'x', path: 'x' });
  assert.equal(a.snapshotId, b.snapshotId);
  assert.notEqual(a.snapshotId, c.snapshotId);
});

test("build output (dist, build, coverage) is left out at the project's root only; installs, .git, frameworks' build directories and tools' caches at any depth", async () => {
  const dir = tempDir('sandburg-project-');
  const files: Record<string, string> = {
    'package.json': '{}',
    'dist/index.js': 'built',
    'build/index.js': 'built',
    '.next/cache.json': '{}',
    'src/build/x.js': 'source',
    'src/dist/y.js': 'source',
    'packages/ui/dist/index.js': 'source',
    'src/.cache/z.js': 'cache',
    'src/node_modules/a/index.js': 'x',
    // A monorepo app's Next.js cache: large, and never source.
    'apps/web/.next/cache/webpack/0.pack': 'x'.repeat(6 * 1024 * 1024),
    'apps/web/.turbo/turbo-build.log': 'x',
    'src/.git/HEAD': 'x',
    'packages/web/.sandburg/x': 'x',
    // Every framework's build directory (framework.ts' buildDirs): a 6 MB Angular cache file must not fail the load.
    '.angular/cache/19.0.0/babel-webpack/big.json': 'x'.repeat(6 * 1024 * 1024),
    '.svelte-kit/generated/root.js': 'x',
    '.nuxt/nuxt.d.ts': 'x',
    '.output/server/index.mjs': 'x',
    '.astro/types.d.ts': 'x',
    'apps/start/.vinxi/build/x.js': 'x',
    '.vercel/project.json': '{}',
    '.parcel-cache/data.mdb': 'x',
    'coverage/lcov.info': 'x',
    'src/coverage/report.ts': 'source',
    // The OS's folder metadata.
    '.DS_Store': 'x',
    'src/Thumbs.db': 'x',
  };
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, dirname(path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const project = await loadProject(dir);
  assert.deepEqual(Object.keys(project.files).sort(), ['package.json', 'packages/ui/dist/index.js', 'src/build/x.js', 'src/coverage/report.ts', 'src/dist/y.js']);
});

test('a package.json saved with a byte order mark (Windows editors) is read, and kept as it is', async () => {
  const pkg = '\uFEFF{"name":"app","workspaces":["packages/*"],"scripts":{"dev":"vite"},"devDependencies":{"vite":"^6.0.0"}}';
  const ui = '\uFEFF{"name":"ui","version":"1.0.0","bin":{"ui-cli":"cli.js"}}';
  const fromFiles = projectFromFiles({ 'package.json': pkg, 'packages/ui/package.json': ui, 'packages/ui/cli.js': '' }, { name: 'dir', path: '/x' });
  assert.equal(fromFiles.packageJson?.name, 'app');
  assert.equal(fromFiles.framework, 'vite');
  assert.equal(fromFiles.files['package.json'], pkg);
  assert.equal(subProject(fromFiles, 'packages/ui').packageJson?.name, 'ui');
  // The install plan links the workspace package, and its bin is found; scripts expand.
  const plan = planOf(fromFiles);
  assert.deepEqual(plan.workspaces, { ui: 'packages/ui' });
  assert.equal(linkedBin(fromFiles, plan, 'ui-cli'), 'node_modules/ui/cli.js');
  assert.notDeepEqual(expandScript(fromFiles.files, '', 'npm run dev'), []);

  // From disk, a monorepo's package found through its root's workspaces.
  const dir = tempDir('sandburg-project-');
  await mkdir(join(dir, 'packages/ui'), { recursive: true });
  await writeFile(join(dir, 'package.json'), pkg);
  await writeFile(join(dir, 'packages/ui/package.json'), '\uFEFF{"name":"ui","dependencies":{"vite":"^6.0.0"}}');
  const fromDisk = await loadProject(dir);
  assert.equal(fromDisk.packageJson?.name, 'app');
  assert.equal(fromDisk.files['package.json'], pkg);
  const app = await loadProject(join(dir, 'packages/ui'));
  assert.equal(app.app, 'packages/ui');
  assert.equal(app.path, dir);

  // A JSON file tree written with one.
  await writeFile(join(dir, 'tree.json'), `\uFEFF${JSON.stringify({ 'package.json': '{"name":"tree"}' })}`);
  assert.equal((await loadProject(join(dir, 'tree.json'))).packageJson?.name, 'tree');
});
