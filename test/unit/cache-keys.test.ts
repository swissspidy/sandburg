/**
 * Keys of caches a run starts from (a dev cache, the host's compiles, a Vite seed): a key is a digest
 * of the project's files, and two different projects must never have the same one, or one could
 * plant what the other's run starts from.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compileForRuntime, type CompileKind } from '../../src/adapters/node/compile.ts';
import { devCacheKey } from '../../src/adapters/node/dev-cache.ts';
import { viteSeed } from '../../src/adapters/node/vite-seed.ts';
import { projectFromFiles } from '../../src/project.ts';
import type { FileTree } from '../../src/types.ts';

const project = (files: FileTree) => projectFromFiles({ 'package.json': '{}', ...files }, { name: 'x', path: 'x' });

test('a binary file and a text file spelling its JSON have different dev-cache keys', () => {
  assert.notEqual(devCacheKey(project({ 'data.bin': { base64: 'AA==' } }), 'k'), devCacheKey(project({ 'data.bin': '{"base64":"AA=="}' }), 'k'));
});

test('a file whose content spells another file does not stand for both in a dev-cache key', () => {
  assert.notEqual(devCacheKey(project({ 'src/a.js': 'x', 'src/b.js': 'y' }), 'k'), devCacheKey(project({ 'src/a.js': 'x\0src/b.js\0y' }), 'k'));
});

test('paths whose lone surrogates differ have different dev-cache keys', () => {
  assert.notEqual(devCacheKey(project({ 'a\ud800': '1', 'a\udfff': '2' }), 'k'), devCacheKey(project({ 'a\ud801': '1', 'a\udfff': '2' }), 'k'));
});

test('the host compiles only known kinds, and only absolute paths without NUL (else its key could be another compile\'s)', () => {
  // As "kind[\0async]\0path\0code", ("esm", sync, "async\0/x.js") was ("esm", async, "/x.js").
  assert.throws(() => compileForRuntime('export {}', 'async\0/x.js', 'esm'), /NUL/);
  // ...and ("esm", sync, "async", "/p\0C") was ("esm", async, "/p", "C"): paths are absolute.
  assert.throws(() => compileForRuntime('/p\0C', 'async', 'esm'), /absolute/);
  assert.throws(() => compileForRuntime('export {}', '/x.js', 'bogus' as CompileKind), /kind/);
});

test('a dev-cache key is stable and depends on the install', () => {
  const files = { 'src/a.js': 'x', 'img.bin': { base64: 'AAEC' } };
  assert.equal(devCacheKey(project(files), 'k'), devCacheKey(project({ ...files }), 'k'));
  assert.notEqual(devCacheKey(project(files), 'k'), devCacheKey(project(files), 'k2'));
});

test("a Vite seed's key is injective in the settings files", () => {
  const key = (files: FileTree) => {
    const seed = viteSeed({ ...project({ 'package.json': '{"dependencies":{"react":"19"}}', 'index.html': '<script type="module" src="/src/main.js"></script>', 'src/main.js': "import 'react';", ...files }), framework: 'vite' }, 'k', 's');
    assert.ok(seed);
    return seed.key;
  };
  assert.notEqual(key({ '.env': { base64: 'AA==' } }), key({ '.env': '{"base64":"AA=="}' }));
  assert.notEqual(key({ '.env': 'x', '.npmrc': 'y' }), key({ '.env': 'x\0.npmrc\0y' }));
});
