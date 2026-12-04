import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Installer, viewedVersion } from '../../src/adapters/node/install.ts';
import type { Project } from '../../src/types.ts';
import { tempDir } from './temp-dir.ts';

// An optional WebAssembly build (Turbopack's, for Next.js) is the newest when an app is installed. A
// newer one noted since (wasm-builds.json, beside the installs) makes the next install of an app that
// depends on the package it builds a new one, with it; other apps keep their installs.

const project = (dependencies: Record<string, string>, devDependencies: Record<string, string> = {}) =>
  ({ files: {}, packageJson: { dependencies, devDependencies } }) as unknown as Project;
const keyOf = (installs: string, p: Project) => (new Installer(installs) as unknown as { plan(p: Project, extra: object): { key: string } }).plan(p, {}).key;

test('a newer optional build noted beside the installs gives apps that depend on its package a new install key', () => {
  const root = tempDir('sandburg-install-builds-');
  const installs = join(root, 'installs');
  const next = project({ next: '16.5.0', react: '19.2.0' });
  const nextDev = project({ react: '19.2.0' }, { next: '16.5.0' });
  const vite = project({ vite: '7.0.0' });
  const before = [next, nextDev, vite].map((p) => keyOf(installs, p));

  writeFileSync(join(root, 'wasm-builds.json'), JSON.stringify({ '@swissspidy/next-turbopack-wasi': { '16.5.0': '16.5.0-sandburg.4' } }));
  const after = [next, nextDev, vite].map((p) => keyOf(installs, p));
  assert.notEqual(after[0], before[0], 'a dependency on next');
  assert.notEqual(after[1], before[1], 'a dev dependency on next');
  assert.equal(after[2], before[2], 'an app without next keeps its install');

  writeFileSync(join(root, 'wasm-builds.json'), JSON.stringify({ '@swissspidy/next-turbopack-wasi': { '16.5.0': '16.5.0-sandburg.5' } }));
  assert.notEqual(keyOf(installs, next), after[0], 'each newer build is a new install');
});

test('no file, an empty or a broken one: the keys are as before', () => {
  const root = tempDir('sandburg-install-builds-');
  const installs = join(root, 'installs');
  const next = project({ next: '16.5.0' });
  const plain = keyOf(installs, next);
  for (const body of ['{}', JSON.stringify({ '@swissspidy/next-turbopack-wasi': {} }), 'not json', '[]']) {
    writeFileSync(join(root, 'wasm-builds.json'), body);
    assert.equal(keyOf(installs, next), plain, body);
  }
});

test("npm view's JSON output is read as the version it names: the newest when a range matches several", () => {
  assert.equal(viewedVersion('"16.5.0-sandburg.4"\n'), '16.5.0-sandburg.4');
  assert.equal(viewedVersion('[\n  "16.5.0-sandburg.2",\n  "16.5.0-sandburg.10",\n  "16.5.0-sandburg.4"\n]\n'), '16.5.0-sandburg.10');
  for (const out of ['', 'not json', '[]', '{}', '"latest"', '42']) assert.equal(viewedVersion(out), null, out);
});
