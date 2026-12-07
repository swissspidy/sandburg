import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Vfs, installedFrom } from '../../src/node-runtime/vfs.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/** A GC once the current job is over (a WeakRef holds its target until then). */
const collect = async () => {
  await new Promise((r) => setTimeout(r, 0));
  gc();
};

test('an installed file is fetched once; a large one again only after its readers let go of it', async () => {
  const fetched: string[] = [];
  const vfs = new Vfs((path) => (fetched.push(path), new Uint8Array(path.endsWith('.wasm') ? 8 << 20 : 100).fill(7)));
  vfs.addRemote('/app/node_modules/a/index.js', 100);
  vfs.addRemote('/app/node_modules/b/b.wasm', 8 << 20);

  vfs.read('/app/node_modules/a/index.js');
  await collect();
  vfs.read('/app/node_modules/a/index.js');
  assert.deepEqual(fetched, ['/app/node_modules/a/index.js'], 'small: kept');

  let held: Uint8Array | null = vfs.read('/app/node_modules/b/b.wasm');
  await collect();
  assert.equal(vfs.read('/app/node_modules/b/b.wasm'), held, 'held by a reader: the same bytes, not fetched again');
  assert.equal(vfs.stat('/app/node_modules/b/b.wasm').size, 8 << 20);
  held = null;
  await collect();
  const again = vfs.read('/app/node_modules/b/b.wasm');
  assert.equal(again.length, 8 << 20);
  assert.equal(again[0], 7);
  assert.deepEqual(fetched.filter((p) => p.endsWith('.wasm')).length, 2, 'let go of: fetched again');
  assert.equal(vfs.stat('/app/node_modules/b/b.wasm').size, 8 << 20);

  // Written over, it is the program's own file, kept as written.
  vfs.write('/app/node_modules/b/b.wasm', new Uint8Array(5 << 20));
  await collect();
  assert.equal(vfs.read('/app/node_modules/b/b.wasm').length, 5 << 20);
  assert.equal(fetched.length, 3);
});

test("a large installed file's bytes fetched for one read alone are that reader's own, held neither here nor by the next reader", () => {
  const handed = new WeakSet<Uint8Array>();
  const vfs = new Vfs((path) => {
    const data = new Uint8Array(path.endsWith('.wasm') ? 8 << 20 : 100).fill(7);
    if (!path.includes('kept')) handed.add(data);
    return data;
  }, (data) => handed.has(data));
  vfs.addRemote('/app/node_modules/b/b.wasm', 8 << 20);
  vfs.addRemote('/app/node_modules/b/kept.wasm', 8 << 20);
  vfs.addRemote('/app/node_modules/b/small.js', 100);

  const first = vfs.readOwn('/app/node_modules/b/b.wasm');
  assert.equal(first.own, true);
  first.data[0] = 1;
  const second = vfs.readOwn('/app/node_modules/b/b.wasm');
  assert.notEqual(second.data, first.data, 'fetched again: the first reader may change its bytes');
  assert.equal(second.data[0], 7);
  // read() keeps holding a large file weakly, as before, and so hands it to no one.
  assert.equal(vfs.read('/app/node_modules/b/b.wasm'), vfs.readOwn('/app/node_modules/b/b.wasm').data);
  assert.equal(vfs.readOwn('/app/node_modules/b/b.wasm').own, false);

  // Bytes the source holds too (a shared bundle's), and small files (kept for the run), are never the reader's.
  assert.equal(vfs.readOwn('/app/node_modules/b/kept.wasm').own, false);
  assert.equal(vfs.readOwn('/app/node_modules/b/small.js').own, false);

  // A tracked file keeps its bytes here, so writing them back is still no change (one not read
  // before, which would otherwise be handed over).
  vfs.addRemote('/app/node_modules/c/c.wasm', 8 << 20);
  vfs.track(['/app/node_modules/c']);
  const tracked = vfs.readOwn('/app/node_modules/c/c.wasm');
  assert.equal(tracked.own, false);
  vfs.write('/app/node_modules/c/c.wasm', tracked.data.slice());
  assert.equal(vfs.trackedChanged(), false);
});

test('a large installed file written over with the bytes it had is no change to a tracked directory', () => {
  const vfs = new Vfs(() => new Uint8Array(8 << 20).fill(7));
  vfs.addRemote('/app/node_modules/.cache/x/big.bin', 8 << 20);
  vfs.track(['/app/node_modules/.cache/x']);
  const held = vfs.read('/app/node_modules/.cache/x/big.bin');
  vfs.write('/app/node_modules/.cache/x/big.bin', new Uint8Array(held));
  assert.equal(vfs.trackedChanged(), false);
  vfs.write('/app/node_modules/.cache/x/big.bin', new Uint8Array(4));
  assert.equal(vfs.trackedChanged(), true);
});

test("the project's files read are recorded once tracked (not node_modules, nor what is only written or listed); a package is installed from a file's directory up", () => {
  const vfs = new Vfs(() => new TextEncoder().encode('{}'));
  vfs.addRemote('/app/node_modules/h3/package.json', 2);
  vfs.addRemote('/app/packages/web/node_modules/zod/package.json', 2);
  vfs.mkdir('/app/src', true);
  vfs.write('/app/src/a.ts', new TextEncoder().encode('a'));
  vfs.write('/app/src/b.ts', new TextEncoder().encode('b'));
  vfs.read('/app/src/a.ts');
  assert.equal(vfs.projectReads(), null, 'not tracked yet');
  vfs.trackReads('/app');
  vfs.read('/app/src/b.ts');
  vfs.read('/app/src/b.ts');
  vfs.read('/app/node_modules/h3/package.json');
  vfs.readdir('/app/src');
  vfs.stat('/app/src/a.ts');
  vfs.write('/app/src/c.ts', new TextEncoder().encode('c'));
  assert.deepEqual(vfs.projectReads(), ['src/b.ts']);
  // Installed where the file imports it from: its directory or one above it, up to the root.
  assert.equal(installedFrom(vfs, '/app', 'h3', 'server/api/hello.ts'), true);
  assert.equal(installedFrom(vfs, '/app', 'zod', 'packages/web/src/main.ts'), true);
  assert.equal(installedFrom(vfs, '/app', 'zod', 'src/main.ts'), false);
  assert.equal(installedFrom(vfs, '/app', 'dayjs', 'src/main.ts'), false);
});

test('rename as rename(2): not into itself, not over a non-empty directory or across kinds; a directory replaces an empty one', () => {
  const vfs = new Vfs(() => new Uint8Array());
  const bytes = new TextEncoder().encode('x');
  vfs.mkdir('/app/src/sub', true);
  vfs.write('/app/src/sub/a', bytes);
  vfs.mkdir('/app/full', true);
  vfs.write('/app/full/b', bytes);
  vfs.write('/app/file', bytes);
  vfs.mkdir('/app/empty');
  const code = (fn: () => void) => {
    try {
      fn();
      return 'ok';
    } catch (e) {
      return (e as { code: string }).code;
    }
  };
  assert.equal(code(() => vfs.rename('/app/src', '/app/src/sub/deeper')), 'EINVAL');
  assert.deepEqual(vfs.readdir('/app/src/sub'), ['a'], 'nothing moved or removed');
  assert.equal(code(() => vfs.rename('/app/src', '/app/full')), 'ENOTEMPTY');
  assert.deepEqual(vfs.readdir('/app/full'), ['b'], 'not merged');
  assert.equal(code(() => vfs.rename('/app/src', '/app/file')), 'ENOTDIR');
  assert.equal(code(() => vfs.rename('/app/file', '/app/full')), 'EISDIR');
  assert.equal(code(() => vfs.rename('/app/missing', '/app/missing')), 'ENOENT');
  assert.equal(code(() => vfs.rename('/app/src', '/app/empty')), 'ok');
  assert.deepEqual(vfs.readdir('/app/empty/sub'), ['a']);
  assert.equal(vfs.exists('/app/src'), false);
});

test("a path's listeners hear of its entries' changes, and with recursive of all below it", () => {
  const vfs = new Vfs(() => new Uint8Array());
  const bytes = new TextEncoder().encode('x');
  vfs.mkdir('/app/w/deep', true);
  const heard: string[] = [];
  const offs = [
    vfs.watchPath('/app/w', false, (e, p) => heard.push(`w ${e} ${p}`)),
    vfs.watchPath('/app', true, (e, p) => heard.push(`app* ${e} ${p}`)),
    vfs.watchPath('/app/w/top', false, (e, p) => heard.push(`top ${e} ${p}`)),
  ];
  vfs.write('/app/w/deep/nested', bytes);
  vfs.write('/app/w/top', bytes);
  vfs.write('/app/w/top', bytes);
  assert.deepEqual(heard, [
    'app* rename /app/w/deep/nested',
    'top rename /app/w/top',
    'w rename /app/w/top',
    'app* rename /app/w/top',
    'top change /app/w/top',
    'w change /app/w/top',
    'app* change /app/w/top',
  ]);
  for (const off of offs) off();
  heard.length = 0;
  vfs.write('/app/w/top', bytes);
  assert.deepEqual(heard, []);
});

test('a file is installed until it is written, renamed or read into memory; a large one read is held weakly and stays installed', () => {
  const vfs = new Vfs((path) => new Uint8Array(path.endsWith('.wasm') ? 8 << 20 : 4));
  vfs.addRemote('/app/node_modules/a/a.wasm', 8 << 20);
  vfs.addRemote('/app/node_modules/a/small.js', 4);
  vfs.addRemote('/app/node_modules/a/b.wasm', 8 << 20);
  vfs.addRemote('/app/node_modules/a/c.wasm', 8 << 20);
  assert.equal(vfs.isInstalled('/app/node_modules/a/../a/a.wasm'), true);
  vfs.read('/app/node_modules/a/a.wasm');
  assert.equal(vfs.isInstalled('/app/node_modules/a/a.wasm'), true);
  vfs.read('/app/node_modules/a/small.js');
  assert.equal(vfs.isInstalled('/app/node_modules/a/small.js'), false);
  vfs.write('/app/node_modules/a/b.wasm', new Uint8Array(8 << 20));
  assert.equal(vfs.isInstalled('/app/node_modules/a/b.wasm'), false);
  vfs.rename('/app/node_modules/a/c.wasm', '/app/node_modules/a/d.wasm');
  assert.equal(vfs.isInstalled('/app/node_modules/a/d.wasm'), false);
  assert.equal(vfs.isInstalled('/app/node_modules/a/c.wasm'), false);
  assert.equal(vfs.isInstalled('/app/node_modules/a'), false);
});

test('rmdir refuses to remove the root directory even recursively', () => {
  const vfs = new Vfs(() => new Uint8Array());
  vfs.mkdir('/app');
  assert.throws(() => vfs.rmdir('/', true), { code: 'EBUSY', errno: -16, message: /resource busy or locked/ });
  assert.equal(vfs.kind('/'), 'dir');
  assert.deepEqual(vfs.readdir('/'), ['app']);
});
