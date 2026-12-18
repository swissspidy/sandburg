import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './temp-dir.ts';
import { compareReleases, fixturesCurrent, fixturesRelease, readmeFor, releaseToPort, withNext } from '../../scripts/next-turbopack-wasi-update.ts';

const now = new Date('2026-12-18T00:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000).toISOString();

test('releases compare by number, not as text', () => {
  assert.ok(compareReleases('16.5.10', '16.5.9') > 0);
  assert.ok(compareReleases('16.10.0', '16.9.9') > 0);
  assert.equal(compareReleases('16.5.1', '16.5.1'), 0);
  assert.throws(() => compareReleases('16.5.1-canary.1', '16.5.1'), /not a release/);
});

test('the patch is ported to the newest release past the cooldown that is newer than every patched one', () => {
  const time = { created: daysAgo(4000), modified: daysAgo(0), '16.5.0': daysAgo(16), '16.5.1': daysAgo(11), '16.5.2': daysAgo(8), '16.5.3': daysAgo(1), '16.6.0-canary.24': daysAgo(20) };
  // 16.5.3 is a day old; 16.5.2 is the newest past the 7 days, and 16.5.1 is skipped for it.
  assert.equal(releaseToPort(time, ['16.5.0'], now), '16.5.2');
  assert.equal(releaseToPort(time, ['16.5.0'], now, 0), '16.5.3');
  // Nothing newer than the newest patch, past the cooldown: nothing to do. An older patch does not count.
  assert.equal(releaseToPort(time, ['16.5.0', '16.5.2'], now), undefined);
  assert.equal(releaseToPort({ '16.5.0': daysAgo(30), '16.4.9': daysAgo(9) }, ['16.5.0'], now), undefined);
  // Prereleases are never ported to, and a release without a time string does not count.
  assert.equal(releaseToPort({ '16.6.0-rc.1': daysAgo(30), '16.6.0': 1 }, ['16.5.0'], now), undefined);
  assert.equal(releaseToPort({ '16.10.0': daysAgo(30), '16.9.0': daysAgo(30) }, ['16.5.0'], now), '16.10.0');
  assert.throws(() => releaseToPort(time, [], now), /no patched release/);
});

test('the fixtures move to the newest release with a published build, only forward', () => {
  const builds = ['0.0.0-stage', '0.0.0-placeholder.0', '16.5.0-sandburg.8', '16.5.1-sandburg.1', '16.5.1-sandburg.2'];
  assert.equal(fixturesRelease('16.5.0', builds), '16.5.1');
  assert.equal(fixturesRelease('16.5.1', builds), undefined);
  assert.equal(fixturesRelease('16.6.0', builds), undefined);
  assert.equal(fixturesRelease('16.5.0', ['16.5.0-sandburg.8']), undefined);
  // What the registry lists is untrusted: only <release>-sandburg.<n> counts.
  assert.equal(fixturesRelease('16.5.0', ['16.5.1-sandburg.x', '16.5.2-other.1', '16.5.3; rm -rf /-sandburg.1', 17]), undefined);
});

test('the fixtures are on one exact release', () => {
  const on = (next: unknown) => JSON.stringify({ dependencies: { next, react: '19.3.1' } });
  assert.equal(fixturesCurrent([on('16.5.0'), on('16.5.0')]), '16.5.0');
  assert.throws(() => fixturesCurrent([on('16.5.0'), on('16.5.1')]), /16\.5\.0, 16\.5\.1/);
  assert.throws(() => fixturesCurrent([on('^16.5.0')]), /not one release/);
  assert.throws(() => fixturesCurrent([JSON.stringify({})]), /not one release/);
});

test("a fixture's next moves, and nothing else in its package.json", () => {
  const text = '{\n  "dependencies": {\n    "next": "16.5.0",\n    "react": "19.3.1"\n  },\n  "devDependencies": {\n\t"next-themes": "1.0.0"\n  }\n}\n';
  assert.equal(withNext(text, '16.5.1'), text.replace('"next": "16.5.0"', '"next": "16.5.1"'));
  assert.throws(() => withNext('{"dependencies":{"next":"1.0.0"},"devDependencies":{"next":"1.0.0"}}', '16.5.1'), /found 2/);
  assert.throws(() => withNext(text, '16.5.1"; "x'), /not a release/);
});

test("the package README's examples name the new release and its first build", () => {
  const readme = readFileSync(fileURLToPath(new URL('../../packages/next-turbopack-wasi/README.md', import.meta.url)), 'utf8');
  const out = readmeFor(readme, '16.6.0');
  assert.match(out, /npm install next@16\.6\.0 @swissspidy\/next-turbopack-wasi@16\.6\.0-sandburg\.1\n/);
  assert.match(out, /build\.sh 16\.6\.0 out/);
  assert.match(out, /swissspidy-next-turbopack-wasi-16\.6\.0-sandburg\.1\.tgz/);
  // The history of the version scheme is left alone.
  assert.match(out, /`16\.5\.0-sandburg\.2` is Next\.js 16\.5\.0's second build/);
  assert.throws(() => readmeFor('no examples here', '16.6.0'), /no example/);
});

test("the workflow fails when a release query does, and the next run finishes one that stopped halfway", () => {
  const workflow = readFileSync(fileURLToPath(new URL('../../.github/workflows/next-turbopack-wasi-update.yml', import.meta.url)), 'utf8');
  // echo's status is the step's: a substitution that fails inside it would go unnoticed.
  assert.doesNotMatch(workflow, /echo "[^"\n]*\$\([^\n]*>> "\$GITHUB_OUTPUT"/);
  assert.equal(workflow.match(/version="\$\(node scripts\/next-turbopack-wasi-update\.ts (port|fixtures)\)"\n\s*echo "version=\$version" >> "\$GITHUB_OUTPUT"/g)?.length, 2);
  // Only port.sh's "does not apply" status opens an issue.
  assert.match(workflow, /if \[ "\$status" = 3 \]; then\n\s*title="Port the Turbopack WASI patch/);
  // A run that stopped halfway is finished by the next one: workflows start only through dispatch(),
  // which skips a workflow that already ran on the branch, and an open pull request does not end a step.
  assert.equal(workflow.match(/gh workflow run /g)?.length, 2);
  assert.equal(workflow.match(/--event workflow_dispatch --json databaseId --jq length\)" = 0 \]; then\n\s*gh workflow run "\$1"/g)?.length, 2);
  assert.equal(workflow.match(/\*" OPEN "\*\) echo "\$branch has an open pull request/g)?.length, 2);
});

const portSh = fileURLToPath(new URL('../../packages/next-turbopack-wasi/port.sh', import.meta.url));
const posixOnly = { skip: process.platform === 'win32' && 'port.sh is a bash script' };

/** A git checkout of one file, a patches directory whose v1.0.0.patch changes it, and port.sh run on them. */
function portSetup(patchText?: string) {
  const root = tempDir('port-sh-');
  const repo = join(root, 'next.js');
  const patches = join(root, 'patches');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' });
  execFileSync('git', ['init', '--quiet', repo]);
  mkdirSync(patches);
  writeFileSync(join(repo, 'lib.rs'), 'fn a() {}\nfn b() {}\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'v1.0.1');
  // The patch, made on this tree as the 1.0.0 one: a changed line and a new file.
  writeFileSync(join(repo, 'lib.rs'), 'fn a() {}\nfn b() { wasi() }\n');
  writeFileSync(join(repo, 'wasi.rs'), 'fn wasi() {}\n');
  git('add', '.');
  writeFileSync(join(patches, 'v1.0.0.patch'), patchText ?? git('diff', '--cached'));
  writeFileSync(join(patches, 'v1.0.0.commit'), 'x\n');
  git('reset', '--quiet', '--hard');
  const run = () => spawnSync('bash', [portSh, '1.0.1', repo], { encoding: 'utf8', env: { ...process.env, NEXT_TURBOPACK_WASI_PATCHES: patches } });
  return { repo, patches, git, run };
}

test('port.sh writes the newest patch as a diff of the release, and its commit, leaving the checkout as it was', posixOnly, () => {
  const { patches, git, run } = portSetup();
  const out = run();
  assert.equal(out.status, 0, out.stderr);
  assert.match(readFileSync(join(patches, 'v1.0.1.patch'), 'utf8'), /\+fn b\(\) \{ wasi\(\) \}[\s\S]*new file mode[\s\S]*\+fn wasi\(\) \{\}/);
  assert.equal(readFileSync(join(patches, 'v1.0.1.commit'), 'utf8').trim(), git('rev-parse', 'HEAD').trim());
  assert.equal(git('status', '--porcelain'), '');
  // A release with a patch is not ported again.
  assert.equal(run().status, 2);
});

test('port.sh exits with 3 when the patch does not apply, and writes nothing', posixOnly, () => {
  const { patches, git, run } = portSetup('diff --git a/lib.rs b/lib.rs\n--- a/lib.rs\n+++ b/lib.rs\n@@ -1 +1 @@\n-fn c() {}\n+fn d() {}\n');
  const out = run();
  assert.equal(out.status, 3, out.stderr);
  assert.match(out.stderr, /v1\.0\.0\.patch does not apply to Next\.js v1\.0\.1[\s\S]*lib\.rs/);
  assert.ok(!existsSync(join(patches, 'v1.0.1.patch')) && !existsSync(join(patches, 'v1.0.1.commit')));
  assert.equal(git('status', '--porcelain'), '');
});

test('port.sh puts the checkout back and removes what it wrote when writing fails after the patch applied', posixOnly, () => {
  const { patches, git, run } = portSetup();
  // The output's path leads nowhere: the write fails, for root too.
  symlinkSync(join(patches, 'missing', 'v1.0.1.patch'), join(patches, 'v1.0.1.patch'));
  const out = run();
  assert.ok(out.status !== 0 && out.status !== 3, `exit ${out.status}: a failed write is not "does not apply"`);
  // Nothing is left at either path, the link included (existsSync follows it, lstatSync does not).
  assert.throws(() => lstatSync(join(patches, 'v1.0.1.patch')), { code: 'ENOENT' });
  assert.ok(!existsSync(join(patches, 'v1.0.1.commit')));
  assert.equal(git('status', '--porcelain'), '');
});

test('port.sh puts the checkout back even when removing what it wrote fails', posixOnly, () => {
  const { repo, patches, git } = portSetup();
  symlinkSync(join(patches, 'missing', 'v1.0.1.patch'), join(patches, 'v1.0.1.patch'));
  // An rm that always fails, ahead of the real one: the cleanup's removal fails, and its reset must run anyway.
  const bin = tempDir('port-sh-bin-');
  writeFileSync(join(bin, 'rm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const out = spawnSync('bash', [portSh, '1.0.1', repo], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: tempDir('port-sh-tmp-'), NEXT_TURBOPACK_WASI_PATCHES: patches } });
  assert.ok(out.status !== 0 && out.status !== 3, `exit ${out.status}`);
  assert.equal(git('status', '--porcelain'), '');
});
