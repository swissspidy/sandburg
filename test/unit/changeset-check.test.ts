import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingChangeset } from '../../scripts/changeset-check.ts';

test('a change to src/ or bin/ needs a changeset; tests, docs, CI and scripts need none', () => {
  assert.match(missingChangeset(['src/cli.ts', 'test/unit/cli.test.ts'])!, /src\/cli\.ts/);
  assert.match(missingChangeset(['bin/sandburg.js'])!, /bin\//);
  assert.equal(missingChangeset(['src/cli.ts', '.changeset/quiet-cli.md']), undefined);
  assert.equal(missingChangeset(['test/unit/x.test.ts', 'docs/testing.md', '.github/workflows/ci.yml', 'scripts/bench.ts']), undefined);
  assert.match(missingChangeset(['src/a.ts', '.changeset/README.md'])!, /src\//, "the changesets README is not a changeset");
  // A removed changeset is no release note; a removed (or moved-away) source file still needs one.
  assert.match(missingChangeset(['src/cli.ts', '.changeset/old.md'], {}, ['.changeset/old.md'])!, /src\/cli\.ts/);
  assert.match(missingChangeset(['src/old.ts', 'scripts/old.ts'], {}, ['src/old.ts'])!, /src\/old\.ts/);
  // A workspace package's sources too, but not its tests or README.
  assert.match(missingChangeset(['packages/sandburg-inspector/src/index.ts'])!, /sandburg-inspector\/src\/index\.ts/);
  assert.equal(missingChangeset(['packages/sandburg-inspector/README.md']), undefined);
  // packages/go-wasi is no workspace: its own workflow releases it.
  assert.equal(missingChangeset(['packages/go-wasi/src/x.go']), undefined);
});

test("package.json needs one only when what users install changes", () => {
  const before = { dependencies: { a: '^1.0.0' }, devDependencies: { b: '^1.0.0' }, scripts: { test: 'x' } };
  assert.equal(missingChangeset(['package.json'], { 'package.json': { before, after: { ...before, devDependencies: { b: '^2.0.0' }, scripts: { test: 'y' } } } }), undefined);
  assert.match(missingChangeset(['package.json'], { 'package.json': { before, after: { ...before, dependencies: { a: '^2.0.0' } } } })!, /dependencies/);
  // A workspace package's package.json, the same way.
  const pkg = 'packages/sandburg-inspector/package.json';
  assert.match(missingChangeset([pkg], { [pkg]: { before, after: { ...before, exports: { '.': './dist/x.js' } } } })!, /sandburg-inspector\/package\.json's exports/);
  assert.equal(missingChangeset([pkg], { [pkg]: { before, after: { ...before, scripts: { build: 'y' } } } }), undefined);
});
