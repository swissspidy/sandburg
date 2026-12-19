import { test } from 'node:test';
import assert from 'node:assert/strict';
import parse from '@changesets/parse';
import { changesetPackages, missingChangeset } from '../../scripts/changeset-check.ts';

const changeset = (...names: string[]) => `---\n${names.map((n) => `"${n}": patch`).join('\n')}\n---\n\nA note.\n`;
const sandburg = { '.changeset/quiet-cli.md': changeset('sandburg') };

test('a change to src/ or bin/ needs a changeset naming sandburg; tests, docs, CI and scripts need none', () => {
  assert.match(missingChangeset(['src/cli.ts', 'test/unit/cli.test.ts'])!, /^sandburg changed \(src\/cli\.ts\)/);
  assert.match(missingChangeset(['bin/sandburg.js'])!, /bin\//);
  assert.equal(missingChangeset(['src/cli.ts', '.changeset/quiet-cli.md'], { changesets: sandburg }), undefined);
  assert.equal(missingChangeset(['test/unit/x.test.ts', 'docs/testing.md', '.github/workflows/ci.yml', 'scripts/bench.ts']), undefined);
  assert.match(missingChangeset(['src/a.ts', '.changeset/README.md'], { changesets: { '.changeset/README.md': changeset('sandburg') } })!, /src\//, 'the changesets README is not a changeset');
  // A removed changeset is no release note; a removed (or moved-away) source file still needs one.
  assert.match(missingChangeset(['src/cli.ts', '.changeset/quiet-cli.md'], { deleted: ['.changeset/quiet-cli.md'], changesets: sandburg })!, /src\/cli\.ts/);
  assert.match(missingChangeset(['src/old.ts', 'scripts/old.ts'], { deleted: ['src/old.ts'] })!, /src\/old\.ts/);
});

test("a workspace package's change needs a changeset naming that package, not just any changeset", () => {
  const inspector = 'packages/sandburg-inspector/src/index.ts';
  assert.match(missingChangeset([inspector])!, /^@swissspidy\/sandburg-inspector changed \(packages\/sandburg-inspector\/src\/index\.ts\)/);
  // A changeset for sandburg alone would release sandburg and leave the inspector's change unreleased.
  assert.match(missingChangeset([inspector, '.changeset/x.md'], { changesets: { '.changeset/x.md': changeset('sandburg') } })!, /sandburg-inspector changed/);
  assert.equal(missingChangeset([inspector, '.changeset/x.md'], { changesets: { '.changeset/x.md': changeset('@swissspidy/sandburg-inspector') } }), undefined);
  // Two packages changed: each must be named, in one changeset or in two.
  const both = [inspector, 'src/cli.ts', '.changeset/x.md'];
  assert.match(missingChangeset(both, { changesets: { '.changeset/x.md': changeset('sandburg') } })!, /^@swissspidy\/sandburg-inspector changed/);
  assert.equal(missingChangeset([...both, '.changeset/y.md'], { changesets: { '.changeset/x.md': changeset('sandburg'), '.changeset/y.md': changeset('@swissspidy/sandburg-inspector') } }), undefined);
  // Not its tests or README; and packages/go-wasi is no workspace: its own workflow releases it.
  assert.equal(missingChangeset(['packages/sandburg-inspector/README.md']), undefined);
  assert.equal(missingChangeset(['packages/go-wasi/src/x.go']), undefined);
});

test('package.json needs one only when what users install changes, naming its package', () => {
  const before = { dependencies: { a: '^1.0.0' }, devDependencies: { b: '^1.0.0' }, scripts: { test: 'x' } };
  assert.equal(missingChangeset(['package.json'], { packageJsons: { 'package.json': { before, after: { ...before, devDependencies: { b: '^2.0.0' }, scripts: { test: 'y' } } } } }), undefined);
  assert.match(missingChangeset(['package.json'], { packageJsons: { 'package.json': { before, after: { ...before, dependencies: { a: '^2.0.0' } } } } })!, /^sandburg changed \(package\.json's dependencies\)/);
  const pkg = 'packages/sandburg-inspector/package.json';
  const exportsChanged = { [pkg]: { before, after: { ...before, exports: { '.': './dist/x.js' } } } };
  assert.match(missingChangeset([pkg], { packageJsons: exportsChanged })!, /sandburg-inspector\/package\.json's exports/);
  assert.match(missingChangeset([pkg, '.changeset/x.md'], { packageJsons: exportsChanged, changesets: { '.changeset/x.md': changeset('sandburg') } })!, /sandburg-inspector/);
  assert.equal(missingChangeset([pkg], { packageJsons: { [pkg]: { before, after: { ...before, scripts: { build: 'y' } } } } }), undefined);
});

test("a changeset's front matter names its packages, quoted or not", () => {
  assert.deepEqual(changesetPackages('---\n"sandburg": minor\n\'@x/a\': patch\nx-b: major\n---\n\nBody: minor\n'), ['sandburg', '@x/a', 'x-b']);
  assert.deepEqual(changesetPackages('---\r\n"sandburg": patch\r\n---\r\n'), ['sandburg']);
  // A trailing YAML comment, as Changesets accepts it; not a type it does not know, or a # with no space.
  assert.deepEqual(changesetPackages('---\n"sandburg": patch # bug fix\n---\n'), ['sandburg']);
  assert.deepEqual(changesetPackages('---\n"sandburg": pat\n"@x/a": patch#x\n---\n'), []);
  // An empty changeset names none; text without front matter is none.
  assert.deepEqual(changesetPackages('---\n---\n'), []);
  assert.deepEqual(changesetPackages('"sandburg": minor'), []);
});

test('the front matter is read as Changesets reads it: quoted types, comments, and no nested metadata', () => {
  const cases = [
    '---\n"sandburg": patch\n---\n\nA note.\n',
    '---\n"sandburg": "patch" # note\n---\n\nA note.\n',
    "---\n'@x/a': 'minor'\nx-b: major\n---\n\nA note.\n",
    '---\n"sandburg": patch # bug fix\n---\n\nA note.\n',
    // Metadata: a nested entry releases nothing.
    '---\n_:\n  sandburg: patch # note\n---\n\nA note.\n',
    '---\n"@x/a": minor\n_:\n  sandburg: patch\n---\n\nA note.\n',
    // A none bump releases nothing either: the change would stay unreleased.
    '---\n"sandburg": none\n"@x/a": patch\n---\n\nA note.\n',
    '---\n---\n\nAn empty changeset.\n',
  ];
  for (const text of cases) {
    const released = parse(text).releases.filter((r) => r.type !== 'none').map((r) => r.name);
    assert.deepEqual(changesetPackages(text), released, text);
  }
});

test('the "Version packages" pull request needs none: a new version is the release, and its moved dependency ranges are part of it', () => {
  const pkg = 'packages/sandburg-preview-ui/package.json';
  const packageJsons = {
    'package.json': { before: { version: '0.6.2' }, after: { version: '0.6.3' } },
    [pkg]: { before: { version: '0.0.0', dependencies: { sandburg: '^0.6.2' } }, after: { version: '0.1.0', dependencies: { sandburg: '^0.6.3' } } },
  };
  // As the release pull request changes them: changesets removed, changelogs and versions written.
  const changed = ['.changeset/a.md', 'CHANGELOG.md', 'package.json', 'package-lock.json', pkg, 'packages/sandburg-preview-ui/CHANGELOG.md'];
  assert.equal(missingChangeset(changed, { packageJsons, deleted: ['.changeset/a.md'] }), undefined);
  // The same dependency change without a new version still needs one.
  const unreleased = { [pkg]: { before: { version: '0.1.0', dependencies: { sandburg: '^0.6.2' } }, after: { version: '0.1.0', dependencies: { sandburg: '^0.6.3' } } } };
  assert.match(missingChangeset([pkg], { packageJsons: unreleased })!, /sandburg-preview-ui changed/);
  // A new package (no version before) is no release: it needs a changeset.
  assert.match(missingChangeset([pkg], { packageJsons: { [pkg]: { before: {}, after: { version: '0.0.0', dependencies: { sandburg: '^0.6.3' } } } } })!, /sandburg-preview-ui changed/);
});
