/** The packages installed beside a project's own (extraDependencies, install-rules.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extraDependencies } from '../../src/adapters/node/install-rules.ts';

const pkg = { name: 'x', dependencies: { next: '^14.0.0', react: '18.2.0' } };

test("SWC's WebAssembly build is installed at the version of next the lockfile locks, not the newest its range allows", () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { '': { dependencies: pkg.dependencies }, 'node_modules/next': { version: '14.1.0' } } });
  assert.deepEqual(extraDependencies({ packageJson: pkg, files: { 'package-lock.json': lock } }), { '@next/swc-wasm-nodejs': '14.1.0' });
  const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { next: { version: '14.1.0' } } });
  assert.deepEqual(extraDependencies({ packageJson: pkg, files: { 'package-lock.json': v1 } }), { '@next/swc-wasm-nodejs': '14.1.0' });
});

test("a lockfile older than package.json (its next outside next's range) is not SWC's version: npm installs another next", () => {
  const lock = JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/next': { version: '14.2.3' } } });
  assert.deepEqual(extraDependencies({ packageJson: { dependencies: { next: '^15.0.0' } }, files: { 'package-lock.json': lock } }), { '@next/swc-wasm-nodejs': '^15.0.0' });
});

test("without a lockfile (or one without next, or one that does not parse) SWC's build takes next's range", () => {
  assert.deepEqual(extraDependencies({ packageJson: pkg, files: {} }), { '@next/swc-wasm-nodejs': '^14.0.0' });
  assert.deepEqual(extraDependencies({ packageJson: pkg, files: { 'package-lock.json': '{"packages":{}}' } }), { '@next/swc-wasm-nodejs': '^14.0.0' });
  assert.deepEqual(extraDependencies({ packageJson: pkg, files: { 'package-lock.json': '{' } }), { '@next/swc-wasm-nodejs': '^14.0.0' });
  assert.deepEqual(extraDependencies({ packageJson: { dependencies: { react: '18.2.0' } }, files: {} }), {});
});
