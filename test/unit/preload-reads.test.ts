/**
 * Preload bundles hold what runs read (markRead in src/adapters/node/index.ts): once runtimes say
 * which of a bundle's files they read, the install's next bundle holds those, and the files they asked
 * for one by one. A report names files of the install only, and only the sandboxes of runs the
 * install was made for shape it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tempDir } from './temp-dir.ts';

const root = tempDir('sandburg-reads-');
process.env.SANDBURG_INSTALL_DIR = join(root, 'installs');
const { serve, grantReads } = await import('../../src/adapters/node/index.ts');
const { preloadEntries } = await import('../../src/adapters/node/preload.ts');

const key = 'd'.repeat(24);
const files = ['node_modules/p/package.json', 'node_modules/p/a.js', 'node_modules/p/b.js', 'node_modules/p/c.js', 'node_modules/p/d.js'];
for (const path of files) {
  mkdirSync(dirname(join(root, 'installs', key, path)), { recursive: true });
  writeFileSync(join(root, 'installs', key, path), path.endsWith('.json') ? '{"name":"p","version":"1.0.0"}' : 'module.exports = 1;');
}
// What earlier runs of the install loaded (a first run's prediction included), before runs said what they read.
mkdirSync(join(root, 'dev-cache'), { recursive: true });
writeFileSync(join(root, 'dev-cache', `preload-${key}.json`), JSON.stringify(['t:node_modules/p/a.js', 'f:node_modules/p/b.js', 't:node_modules/p/c.js', 't:node_modules/p/d.js']));

const request = (path: string, query: Record<string, string> = {}, sandbox = 's-own') => serve({ method: 'GET', path, query: new URLSearchParams(query), sandbox, body: async () => Buffer.alloc(0) });
const report = (k: string, entries: string[], sandbox = 's-own') => request(`/__sandburg/nm/${k}/read`, { files: entries.join('\n') }, sandbox);
// The install's run is in sandbox s-own.
grantReads(key, Promise.resolve('s-own'));
await new Promise((r) => setImmediate(r));

test('until runs say what they read, a bundle holds every file runs loaded', async () => {
  assert.deepEqual(await preloadEntries(key), ['t:node_modules/p/a.js', 'f:node_modules/p/b.js', 't:node_modules/p/c.js', 't:node_modules/p/d.js']);
});

test('another sandbox does not shape the install\'s bundles, by reports or by the files it asks for', async () => {
  // It serves itself files by key (as any sandbox may), and reports a subset, with and without a sandbox.
  assert.equal((await request(`/__sandburg/nm/${key}/f/node_modules/p/b.js`, {}, 's-other'))?.status, 200);
  assert.equal((await report(key, ['t/node_modules/p/a.js'], 's-other'))?.status, 204);
  assert.equal((await serve({ method: 'GET', path: `/__sandburg/nm/${key}/read`, query: new URLSearchParams({ files: 't/node_modules/p/a.js' }), body: async () => Buffer.alloc(0) }))?.status, 204);
  // A run of another install, granted for its own key only.
  grantReads('e'.repeat(24), Promise.resolve('s-else'));
  await new Promise((r) => setImmediate(r));
  assert.equal((await report(key, ['t/node_modules/p/a.js'], 's-else'))?.status, 204);
  // oxlint-disable-next-line sandburg/test-no-fixed-wait -- asserts another install's report changes nothing: no state to poll for
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await preloadEntries(key)).length, 4);
});

test('then what they read from bundles and asked for, in the order first loaded', async () => {
  // Reports that name nothing of the install change nothing: other paths, modes, escapes, another install.
  for (const bogus of [['t/node_modules/q/x.js'], ['x/node_modules/p/b.js'], ['t:node_modules/p/b.js'], ['t/node_modules/p/../p/b.js'], ['']]) assert.equal((await report(key, bogus))?.status, 204);
  assert.equal((await report('e'.repeat(24), ['t/node_modules/p/a.js']))?.status, 204);
  assert.equal((await preloadEntries(key)).length, 4);

  assert.equal((await report(key, ['t/node_modules/p/c.js', 't/node_modules/p/a.js']))?.status, 204);
  assert.deepEqual(await preloadEntries(key), ['t:node_modules/p/a.js', 't:node_modules/p/c.js']);
  // A file asked for on its own is read too.
  assert.equal((await request(`/__sandburg/nm/${key}/f/node_modules/p/b.js`))?.status, 200);
  // Recorded asynchronously.
  for (let i = 0; i < 200 && (await preloadEntries(key)).length < 3; i++) await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(await preloadEntries(key), ['t:node_modules/p/a.js', 'f:node_modules/p/b.js', 't:node_modules/p/c.js']);
});

test('a file read from a bundle that runs never asked for one by one (borrowed from another install) stays', async () => {
  // f:node_modules/p/d.js is not in the install's own list (t: is): a bundle borrowed it from another install's.
  assert.equal((await report(key, ['f/node_modules/p/d.js']))?.status, 204);
  assert.deepEqual(await preloadEntries(key), ['t:node_modules/p/a.js', 'f:node_modules/p/b.js', 't:node_modules/p/c.js', 'f:node_modules/p/d.js']);
});

test('a large file the helper downloads on the side is not read until a run says so', async () => {
  // The digest helper's download (?side=1) of a file the bundle only names takes it off the read
  // list: a run that never reads it (swc's binary in a Turbopack run) stops downloading it.
  assert.equal((await report(key, ['f/node_modules/p/package.json']))?.status, 204);
  assert.ok((await preloadEntries(key)).includes('f:node_modules/p/package.json'));
  assert.equal((await request(`/__sandburg/nm/${key}/f/node_modules/p/package.json`, { side: '1' }, 's-other'))?.status, 200);
  // oxlint-disable-next-line sandburg/test-no-fixed-wait -- asserts another sandbox does not unmark it: no state to poll for
  await new Promise((r) => setTimeout(r, 50));
  assert.ok((await preloadEntries(key)).includes('f:node_modules/p/package.json'), 'another sandbox does not unmark it');
  assert.equal((await request(`/__sandburg/nm/${key}/f/node_modules/p/package.json`, { side: '1' }))?.status, 200);
  for (let i = 0; i < 200 && (await preloadEntries(key)).includes('f:node_modules/p/package.json'); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(!(await preloadEntries(key)).includes('f:node_modules/p/package.json'));
  // A run that reads it says so, and it is back.
  assert.equal((await report(key, ['f/node_modules/p/package.json']))?.status, 204);
  assert.ok((await preloadEntries(key)).includes('f:node_modules/p/package.json'));
});

test("a side download never empties the read list (that would mean no run said what it read)", async () => {
  const lone = 'f'.repeat(24);
  mkdirSync(join(root, 'installs', lone, 'node_modules/p'), { recursive: true });
  writeFileSync(join(root, 'installs', lone, 'node_modules/p/big.wasm'), 'w');
  writeFileSync(join(root, 'installs', lone, 'node_modules/p/a.js'), 'module.exports = 1;');
  grantReads(lone, Promise.resolve('s-own'));
  await new Promise((r) => setImmediate(r));
  assert.equal((await report(lone, ['f/node_modules/p/big.wasm']))?.status, 204);
  assert.equal((await request(`/__sandburg/nm/${lone}/f/node_modules/p/big.wasm`, { side: '1' }))?.status, 200);
  // oxlint-disable-next-line sandburg/test-no-fixed-wait -- asserts the lone read is kept: no state to poll for
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(await preloadEntries(lone), ['f:node_modules/p/big.wasm']);
});
