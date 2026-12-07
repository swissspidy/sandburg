import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SnapshotStore, manifestOf, snapshotId } from '../../src/store.ts';
import { loadProject, projectFromFiles } from '../../src/project.ts';
import { tempDir } from './temp-dir.ts';

test('snapshot ids depend on content only, not order or name', () => {
  const a = snapshotId(manifestOf({ 'a.txt': 'A', 'b.txt': 'B' }));
  const b = snapshotId(manifestOf({ 'b.txt': 'B', 'a.txt': 'A' }));
  assert.equal(a, b);
  assert.notEqual(a, snapshotId(manifestOf({ 'a.txt': 'A', 'b.txt': 'b' })));
  assert.notEqual(a, snapshotId(manifestOf({ 'a.txt': 'A', 'c.txt': 'B' })));
  // String and base64 forms of the same bytes are the same blob.
  assert.equal(snapshotId(manifestOf({ x: 'hi' })), snapshotId(manifestOf({ x: { base64: Buffer.from('hi').toString('base64') } })));
});

test('store round-trips files, dedupes, resolves prefixes and detects corruption', async () => {
  const root = tempDir('sandburg-store-');
  try {
    const store = new SnapshotStore(root);
    const files = { 'index.html': '<h1>x</h1>', 'img.bin': { base64: Buffer.from([0, 1, 2, 255]).toString('base64') } };
    const id = await store.put(files, 'demo');
    assert.equal(await store.put(files, 'renamed'), id);
    assert.equal(id, projectFromFiles(files, { name: 'x', path: 'x' }).snapshotId);

    const { record, files: back } = await store.get(id.slice(0, 10));
    assert.equal(record.name, 'demo');
    assert.deepEqual(back, files);

    const project = await loadProject(`snapshot:${id.slice(0, 12)}`, store);
    assert.equal(project.snapshotId, id);

    await writeFile(join(root, 'blobs', record.files['index.html'].slice(0, 2), record.files['index.html']), 'tampered');
    await assert.rejects(store.get(id), /corrupt blob/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('two different trees never share a snapshot id', () => {
  const hx = manifestOf({ a: 'x' }).files.a;
  // As "path\0blob\n" lines, this one path spelled both of the other tree's files.
  assert.notEqual(snapshotId(manifestOf({ a: 'x', b: 'y' })), snapshotId(manifestOf({ [`a\0${hx}\nb`]: 'y' })));
});

test("a JSON project's paths with a NUL, a line break or a lone surrogate are refused; a tab is a name", async () => {
  const root = tempDir('sandburg-store-');
  const tree = join(root, 'tree.json');
  try {
    for (const path of ['a\0b', 'a\nb', 'a\rb', 'a\ud800b']) {
      await writeFile(tree, JSON.stringify({ 'index.html': 'x', [path]: 'y' }));
      await assert.rejects(loadProject(tree), /NUL or a line break|not well-formed/);
    }
    await writeFile(tree, JSON.stringify({ 'index.html': 'x', 'a\tb': 'y' }));
    assert.ok('a\tb' in (await loadProject(tree)).files);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('puts of the same tree at once never replace the record the first of them stored', async () => {
  const root = tempDir('sandburg-store-');
  try {
    const store = new SnapshotStore(root);
    const files = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`f${i}.txt`, `x${i}`]));
    const record = () => readFile(join(root, 'snapshots', `${snapshotId(manifestOf(files))}.json`), 'utf8');
    // Both find no record and write one; the record seen when the first put returns is the one kept.
    const puts = ['a', 'b', 'c'].map((name) => store.put(files, name));
    const stored = await Promise.race(puts.map((p) => p.then(record)));
    await Promise.all(puts);
    assert.equal(await record(), stored);
    assert.deepEqual((await readdir(join(root, 'snapshots'))).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a write's leftover temp record (a crash before its rename) is not a snapshot", async () => {
  const root = tempDir('sandburg-store-');
  try {
    const store = new SnapshotStore(root);
    const id = await store.put({ 'index.html': '<h1>hi</h1>' }, 'x');
    await writeFile(join(root, 'snapshots', `${id}.json.12345.abc`), '{');
    assert.equal(await store.resolve(id.slice(0, 12)), id);
    await writeFile(join(root, 'snapshots', `${'ab'.repeat(32)}.json.999.zz`), '{');
    await assert.rejects(store.resolve('abababab'), /not found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('__proto__ file paths stay own properties in JSON trees, manifests and snapshots; empty and drive paths are refused', async () => {
  const root = tempDir('sandburg-store-');
  const tree = join(root, 'tree.json');
  try {
    await writeFile(tree, '{"__proto__":{"base64":"AAEC"},"index.html":"<h1>ok</h1>"}');
    const project = await loadProject(tree);
    assert.equal(Object.getPrototypeOf(project.files), Object.prototype);
    assert.deepEqual(Object.keys(project.files).sort(), ['__proto__', 'index.html']);
    const manifest = manifestOf(project.files);
    assert.deepEqual(Object.keys(manifest.files).sort(), ['__proto__', 'index.html']);

    const store = new SnapshotStore(root);
    const id = await store.put(project.files, 'proto');
    const back = await store.get(id);
    assert.equal(Object.getPrototypeOf(back.files), Object.prototype);
    assert.deepEqual(Object.keys(back.files).sort(), ['__proto__', 'index.html']);

    for (const bad of ['', '/', './', 'C:/outside.txt', 'c:\\outside.txt']) {
      await writeFile(tree, JSON.stringify({ [bad]: 'x' }));
      await assert.rejects(loadProject(tree), /empty file path|escapes project root/, JSON.stringify(bad));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
