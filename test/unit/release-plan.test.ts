import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packages, releasePlan, tagOf, workspaceDirs } from '../../scripts/release-plan.ts';
import { tempDir } from './temp-dir.ts';

function repo(pkgs: Record<string, { name: string; version: string; private?: boolean }>): string {
  const root = tempDir('sandburg-release-plan-');
  for (const [dir, pkg] of Object.entries(pkgs)) {
    mkdirSync(join(root, dir), { recursive: true });
    const workspaces = dir === '.' ? { workspaces: ['.', ...Object.keys(pkgs).filter((d) => d !== '.')] } : {};
    writeFileSync(join(root, dir, 'package.json'), JSON.stringify({ ...pkg, ...workspaces }));
  }
  // A directory under packages/ that is no workspace (as go-wasi is): not a package of the plan.
  mkdirSync(join(root, 'packages/other'), { recursive: true });
  writeFileSync(join(root, 'packages/other/package.json'), JSON.stringify({ name: 'other', version: '1.0.0' }));
  return root;
}

test("sandburg keeps its v<version> tags; a workspace package's tag is Changesets' <name>@<version>", () => {
  assert.equal(tagOf('sandburg', '0.7.0'), 'v0.7.0');
  assert.equal(tagOf('@swissspidy/sandburg-inspector', '0.1.0'), '@swissspidy/sandburg-inspector@0.1.0');
});

test('a release is each package whose version has no tag, not a private or never-versioned one', () => {
  const root = repo({
    '.': { name: 'sandburg', version: '0.7.0' },
    'packages/b': { name: '@x/b', version: '0.1.0' },
    'packages/a': { name: '@x/a', version: '0.2.0' },
    'packages/new': { name: '@x/new', version: '0.0.0' },
    'packages/internal': { name: '@x/internal', version: '1.0.0', private: true },
  });
  assert.deepEqual(packages(root).map((p) => p.dir), ['.', 'packages/a', 'packages/b', 'packages/internal', 'packages/new']);
  const tags = new Set(['v0.7.0', '@x/a@0.2.0']);
  assert.deepEqual(releasePlan((t) => tags.has(t), root), [{ dir: 'packages/b', name: '@x/b', version: '0.1.0', tag: '@x/b@0.1.0' }]);
  assert.deepEqual(releasePlan(() => false, root).map((r) => r.tag), ['v0.7.0', '@x/a@0.2.0', '@x/b@0.1.0']);
});

test("the repository's packages are sandburg and the three UI packages", () => {
  assert.deepEqual(workspaceDirs(), ['packages/sandburg-code-explorer', 'packages/sandburg-inspector', 'packages/sandburg-preview-ui']);
  assert.deepEqual(
    packages().map((p) => p.name),
    ['sandburg', '@swissspidy/sandburg-code-explorer', '@swissspidy/sandburg-inspector', '@swissspidy/sandburg-preview-ui'],
  );
});
