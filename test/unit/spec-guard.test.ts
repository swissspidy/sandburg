import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertRegistryLockfile, assertRegistryManifest, isRegistrySpec, UnsupportedDependencyError } from '../../src/adapters/node/spec-guard.ts';

// The host installs an untrusted project's dependencies with npm. A git or directory dependency's
// `prepare` script runs on the host even under --ignore-scripts (pacote prepares git and dir deps).
// So only registry specs are installed; anything with a protocol or a path is refused before npm runs.

test('isRegistrySpec accepts semver ranges, tags and npm: aliases', () => {
  for (const spec of ['^1.2.3', '~1.2', '1.2.3', '1.2.3-beta.1', '*', 'latest', 'next', '>=1 <2', '1 || 2', '1.x', 'X', '', '  ^2.0.0 ', 'npm:left-pad@^1.3.0', 'npm:@scope/pkg@1', 'npm:other', 'npm:string-width@^4.2.0', 'npm:@scope/pkg']) {
    assert.equal(isRegistrySpec(spec), true, spec);
  }
});

test('isRegistrySpec rejects git, file, link, workspace, URLs, shorthands and paths', () => {
  for (const spec of [
    'git+ssh://git@github.com/a/b.git',
    'git+https://github.com/a/b.git#v1',
    'git://github.com/a/b',
    'github:owner/repo',
    'gitlab:owner/repo',
    'bitbucket:owner/repo',
    'gist:id',
    'file:../local',
    'file:./x.tgz',
    'link:../pkg',
    'workspace:*',
    'https://example.com/x.tgz',
    'http://example.com/x.tgz',
    'owner/repo',
    'owner/repo#semver:^1',
    '../local',
    './local',
    '/abs/path',
    '.',
    '..',
    'npm:../escape', // alias range must be a registry range too
    'npm:git+ssh://x',
    'foo.tgz',
    '.tgz',
    'a.tar',
    'b.tar.gz',
    '.jsonfile',
    'npm:b.tgz',
    'npm:.tar.gz',
    'npm:@scope/n.tgz',
  ]) {
    assert.equal(isRegistrySpec(spec), false, spec);
  }
});

test('assertRegistryManifest refuses a git dependency', () => {
  assert.throws(() => assertRegistryManifest({ dependencies: { x: 'git+ssh://git@h/r.git' } }), (e: unknown) => e instanceof UnsupportedDependencyError && e.code === 'UNSUPPORTED');
});

test('assertRegistryManifest refuses git/file in devDependencies and overrides', () => {
  assert.throws(() => assertRegistryManifest({ devDependencies: { x: 'github:a/b' } }), UnsupportedDependencyError);
  assert.throws(() => assertRegistryManifest({ overrides: { x: 'file:../y' } }), UnsupportedDependencyError);
  assert.throws(() => assertRegistryManifest({ overrides: { x: { '.': 'git://h/r', foo: '^1' } } }), UnsupportedDependencyError);
});

test('assertRegistryManifest allows registry manifests, including an override alias and a $-reuse', () => {
  assert.doesNotThrow(() => assertRegistryManifest({ dependencies: { a: '^1.0.0', b: 'npm:c@^2' }, devDependencies: { d: 'latest' }, overrides: { e: '^1', f: { g: '$e' } } }));
});

test('assertRegistryLockfile refuses git/file/link entries in a v3 lockfile', () => {
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/x': { version: '1.0.0', resolved: 'git+ssh://git@h/r.git#abc' } } })), UnsupportedDependencyError);
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/x': { link: true, resolved: '../x' } } })), UnsupportedDependencyError);
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/x': { resolved: 'file:../x.tgz' } } })), UnsupportedDependencyError);
});

test('assertRegistryLockfile refuses git entries in a v1 lockfile', () => {
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ dependencies: { x: { version: 'git+https://h/r.git#abc', from: 'git+https://h/r.git' } } })), UnsupportedDependencyError);
});

test('assertRegistryLockfile allows an npm: alias version in a v1/v2 tree, but not an alias to a path', () => {
  const alias = { version: 'npm:string-width@4.2.3', resolved: 'https://registry.npmjs.org/string-width/-/string-width-4.2.3.tgz', from: 'npm:string-width@^4.2.0' };
  assert.doesNotThrow(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 2, dependencies: { 'string-width-cjs': alias } })));
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ dependencies: { x: { version: 'npm:../x.tgz' } } })), UnsupportedDependencyError);
});

test('assertRegistryLockfile allows a registry lockfile and ignores non-JSON', () => {
  assert.doesNotThrow(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/x': { version: '1.0.0', resolved: 'https://registry.npmjs.org/x/-/x-1.0.0.tgz', integrity: 'sha512-x' } } })));
  assert.doesNotThrow(() => assertRegistryLockfile('not json at all'));
});

// A lockfile may name any tarball of the registry for an entry, with that tarball's integrity: the
// entry must be resolved to its own package's tarball, or another package is installed under its name.
const registries = new Set(['https://registry.npmjs.org']);
const v3 = (packages: Record<string, unknown>) => JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...packages } });
const tgz = (path: string) => `https://registry.npmjs.org/${path}`;

test('assertRegistryLockfile refuses an entry resolved to another package\'s tarball, naming what it expected', () => {
  const isNumber = { resolved: tgz('is-number/-/is-number-7.0.0.tgz'), integrity: 'sha512-41Cifkg6e8TylSpdtTpeLVMqvSBEVzTttHvERD741+pnZ8ANv0004MRL43QKPDlK9cGvNp6NZWZUBlbGXYxxng==' };
  assert.throws(
    () => assertRegistryLockfile(v3({ 'node_modules/is-number': { version: '7.0.0', ...isNumber }, 'node_modules/ms': { version: '2.1.3', ...isNumber } }), registries),
    (e: Error) => e instanceof UnsupportedDependencyError && e.message.includes('node_modules/ms') && e.message.includes('https://registry.npmjs.org/ms/-/ms-2.1.3.tgz'),
  );
  // Another version of the same package, a nested entry, a scoped one, a path that walks out, a query.
  for (const [loc, entry] of [
    ['node_modules/ms', { version: '2.1.3', resolved: tgz('ms/-/ms-2.1.2.tgz') }],
    ['node_modules/a/node_modules/ms', { version: '2.1.3', resolved: tgz('is-number/-/is-number-7.0.0.tgz') }],
    ['node_modules/@types/ms', { version: '0.7.34', resolved: tgz('@types/node/-/node-0.7.34.tgz') }],
    ['node_modules/@types/ms', { version: '0.7.34', resolved: tgz('ms/-/ms-0.7.34.tgz') }],
    ['node_modules/ms', { version: '2.1.3/../../../is-number/-/is-number-7.0.0', resolved: tgz('is-number/-/is-number-7.0.0.tgz') }],
    ['node_modules/ms', { version: '2.1.3', resolved: `${tgz('ms/-/ms-2.1.3.tgz')}?x=1` }],
    ['node_modules/ms', { resolved: tgz('ms/-/ms-2.1.3.tgz') }],
    ['node_modules/foo', { name: 'ms', version: '2.1.3', resolved: tgz('foo/-/foo-2.1.3.tgz') }],
    ['packages/x', { version: '1.0.0', resolved: tgz('x/-/x-1.0.0.tgz') }],
  ] as const) {
    assert.throws(() => assertRegistryLockfile(v3({ [loc]: entry }), registries), UnsupportedDependencyError, `${loc} ${JSON.stringify(entry)}`);
  }
  // v1: by name, and an alias by the package its version names.
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: { ms: { version: '2.1.3', ...isNumber } } }), registries), UnsupportedDependencyError);
  assert.throws(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: { foo: { version: 'npm:ms@2.1.3', ...isNumber } } }), registries), UnsupportedDependencyError);
});

test('assertRegistryLockfile allows the tarball URLs npm writes: scoped, nested, aliased (v3 and v1), prerelease, on a mirror with a path', () => {
  // As `npm install --package-lock-only` writes them for `"foo": "npm:ms@2.1.3"`, `"bar": "npm:@types/ms@0.7.34"`.
  assert.doesNotThrow(() => assertRegistryLockfile(v3({
    'node_modules/@types/ms': { version: '0.7.34', resolved: tgz('@types/ms/-/ms-0.7.34.tgz') },
    'node_modules/bar': { name: '@types/ms', version: '0.7.34', resolved: tgz('@types/ms/-/ms-0.7.34.tgz') },
    'node_modules/foo': { name: 'ms', version: '2.1.3', resolved: tgz('ms/-/ms-2.1.3.tgz') },
    'node_modules/a/node_modules/@s/b': { version: '1.0.0-rc.1+build.5', resolved: tgz('@s/b/-/b-1.0.0-rc.1+build.5.tgz') },
    'node_modules/bundled': { version: '1.0.0', inBundle: true },
  }), registries));
  assert.doesNotThrow(() => assertRegistryLockfile(JSON.stringify({ lockfileVersion: 1, dependencies: { foo: { version: 'npm:@types/ms@0.7.34', resolved: tgz('@types/ms/-/ms-0.7.34.tgz') }, ms: { version: '2.1.3', resolved: tgz('ms/-/ms-2.1.3.tgz') } } }), registries));
  for (const mirror of ['https://mirror.example/npm', 'https://mirror.example/npm/']) {
    const configured = new Set(['https://registry.npmjs.org', mirror.replace(/\/$/, '')]);
    assert.doesNotThrow(() => assertRegistryLockfile(v3({ 'node_modules/@s/b': { version: '1.0.0', resolved: 'https://mirror.example/npm/@s/b/-/b-1.0.0.tgz' } }), configured));
  }
});

test('assertRegistryLockfile allows every package-lock.json of the repository and its fixtures (their registry entries)', async () => {
  const { readFileSync, readdirSync, existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const root = join(import.meta.dirname, '..', '..');
  const locks = [join(root, 'package-lock.json')];
  for (const dir of ['fixtures', 'corpus']) {
    for (const app of existsSync(join(root, dir)) ? readdirSync(join(root, dir)) : []) {
      if (existsSync(join(root, dir, app, 'package-lock.json'))) locks.push(join(root, dir, app, 'package-lock.json'));
    }
  }
  assert.ok(locks.length >= 2);
  for (const file of locks) {
    const lock = JSON.parse(readFileSync(file, 'utf8')) as { packages: Record<string, { link?: boolean }> };
    // A workspace's link and directory entries are local packages, taken out before the check (local-packages.ts).
    const packages = Object.fromEntries(Object.entries(lock.packages).filter(([loc, e]) => loc === '' || (loc.includes('node_modules/') && !e.link)));
    assert.doesNotThrow(() => assertRegistryLockfile(JSON.stringify({ ...lock, packages }), registries), file);
  }
});

// Property fuzz: isRegistrySpec must never accept a spec that npm's own npm-package-arg classifies as
// anything but a registry version/range/tag or an alias to one. npa is npm's parser, so agreement
// means the allowlist cannot be slipped a git/file/directory/remote spec. Uses the npm of this node:
// the one that started the tests or is beside node.exe (npmCliScript), the one of this node's prefix
// (<prefix>/lib/node_modules/npm, as on POSIX), or the one an `npm` on PATH links to.
test('isRegistrySpec never accepts a spec npm-package-arg calls non-registry (fuzz, fixed seed)', async (t) => {
  const { createRequire } = await import('node:module');
  const { delimiter, dirname, join } = await import('node:path');
  const { realpathSync } = await import('node:fs');
  const { npmCliScript } = await import('../../src/adapters/node/npm-cli.ts');
  type Npa = { resolve(name: string, spec: string): { type: string; subSpec?: { type: string } } };
  // npm's own directory (the parent of its bin/), for each place it may be.
  const cli = npmCliScript();
  const roots = [
    ...(cli ? [dirname(dirname(cli))] : []),
    join(dirname(process.execPath), 'node_modules', 'npm'),
    join(dirname(dirname(process.execPath)), 'lib', 'node_modules', 'npm'),
    ...(process.env.PATH ?? '').split(delimiter).flatMap((dir) => {
      try {
        return dir ? [dirname(dirname(realpathSync(join(dir, 'npm'))))] : [];
      } catch {
        return [];
      }
    }),
  ];
  const load = (root: string): Npa | null => {
    try {
      return createRequire(join(root, 'package.json'))(join(root, 'node_modules', 'npm-package-arg')) as Npa;
    } catch {
      return null;
    }
  };
  const found = roots.map(load).find((loaded) => loaded !== null);
  if (!found) return void t.skip(`npm's npm-package-arg was not found (looked in ${[...new Set(roots)].join(', ')})`);
  const npa: Npa = found;
  const registryType = (t: string) => t === 'version' || t === 'range' || t === 'tag';
  const parts = ['^', '~', '1', '2', '.', '0', 'x', '*', '|', ' ', '>', '<', '=', '-', '+', 'latest', 'next', 'beta', ':', '/', '\\', 'git+', 'ssh', 'file', 'link', 'http', '://', 'github', 'workspace', 'npm:', '@scope/n', 'a', 'b', '.tgz', '..'];
  let seed = 0x1234;
  const rnd = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 0x2c9277b5) + 0x6d2b79f5) | 0) >>> 0) / 4294967296;
  for (let i = 0; i < 50_000; i++) {
    let spec = '';
    const n = Math.floor(rnd() * 6);
    for (let k = 0; k < n; k++) spec += parts[Math.floor(rnd() * parts.length)];
    if (!isRegistrySpec(spec)) continue;
    let type: string | null = null;
    let sub: string | undefined;
    try {
      const r = npa.resolve("p", spec.trim());
      type = r.type;
      sub = r.subSpec?.type;
    } catch {
      continue; // npa could not parse it; npm would reject it too, no fetch
    }
    const ok = registryType(type) || (type === 'alias' && (sub === undefined || registryType(sub)));
    assert.ok(ok, `isRegistrySpec accepted ${JSON.stringify(spec)} but npa calls it ${type}${sub ? `/${sub}` : ''}`);
  }
});

test('a path written with backslashes is named a local directory dependency', async () => {
  const { unsupportedDependency } = await import('../../src/adapters/node/spec-guard.ts');
  for (const spec of ['..\\lib', '.\\lib', '~\\x', '\\abs']) assert.match(unsupportedDependency('x', spec).message, /a local directory dependency/, spec);
});
