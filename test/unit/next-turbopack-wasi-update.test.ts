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

const posixOnly = { skip: process.platform === 'win32' && 'the workflow and port.sh are bash scripts' };
const workflow = readFileSync(fileURLToPath(new URL('../../.github/workflows/next-turbopack-wasi-update.yml', import.meta.url)), 'utf8');

test("the workflow fails when a release query does, and the next run finishes one that stopped halfway", () => {
  // echo's status is the step's: a substitution that fails inside it would go unnoticed.
  assert.doesNotMatch(workflow, /echo "[^"\n]*\$\([^\n]*>> "\$GITHUB_OUTPUT"/);
  assert.equal(workflow.match(/version="\$\(node scripts\/next-turbopack-wasi-update\.ts (port|fixtures)\)"\n\s*echo "version=\$version" >> "\$GITHUB_OUTPUT"/g)?.length, 2);
  // Only port.sh's "does not apply" status opens an issue.
  assert.match(workflow, /if \[ "\$status" = 3 \]; then\n\s*title="Port the Turbopack WASI patch/);
  // A run that stopped halfway is finished by the next one: workflows start only through dispatch(),
  // which skips a workflow that already ran on the branch, and an open pull request does not end a step.
  assert.equal(workflow.match(/gh workflow run /g)?.length, 2);
});

/** The run script of the workflow's step with this name, as bash gets it. */
function stepScript(name: string) {
  const lines = workflow.split('\n');
  const at = lines.findIndex((line) => line === `      - name: ${name}`);
  assert.ok(at >= 0, `no step ${name}`);
  const run = lines.findIndex((line, i) => i > at && line === '        run: |');
  const body: string[] = [];
  for (const line of lines.slice(run + 1)) {
    if (line !== '' && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

/**
 * Runs a step's script as Actions does (bash -eo pipefail) in an empty directory, with a gh that logs
 * its arguments and answers: pr list prints `prs`; the branch lookup fails as for a missing branch,
 * but its head commit is head0 when asked for; run list counts no run on head0 and one on any other
 * commit; issue list prints 0; run list and issue list fail with `queriesFail`; the rest succeed. port.sh is a
 * stand-in that exits with 3 ("does not apply").
 */
function runStep(name: string, { prs, queriesFail }: { prs: string; queriesFail: boolean }) {
  const dir = tempDir('update-step-');
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), `#!/bin/bash
echo "gh $*" >> "$STEP_LOG"
case "$1 $2" in
  "pr list") echo "$STEP_PRS" ;;
  "api "*) case "$*" in *"--jq .commit.sha"*) echo head0 ;; *) exit 1 ;; esac ;;
  "run list") [ "$STEP_FAIL" = 1 ] && exit 1; case "$*" in *"--commit head0 "*) echo 0 ;; *) echo 1 ;; esac ;;
  "issue list") [ "$STEP_FAIL" = 1 ] && exit 1; echo 0 ;;
esac
`, { mode: 0o755 });
  mkdirSync(join(dir, 'packages', 'next-turbopack-wasi'), { recursive: true });
  writeFileSync(join(dir, 'packages', 'next-turbopack-wasi', 'port.sh'), '#!/bin/bash\necho "port.sh $*" >> "$STEP_LOG"\nexit 3\n', { mode: 0o755 });
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const out = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', stepScript(name)], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, STEP_LOG: log, STEP_PRS: prs, STEP_FAIL: queriesFail ? '1' : '0', GH_TOKEN: 'x', VERSION: '1.2.3', GITHUB_REPOSITORY: 'o/r', RUNNER_TEMP: dir, GITHUB_SERVER_URL: 'https://github.com', GITHUB_RUN_ID: '1' },
  });
  return { status: out.status, output: out.stdout + out.stderr, calls: readFileSync(log, 'utf8') };
}

const steps = ['Port the patch, then open a pull request (or an issue)', 'Move the fixtures, then open a pull request'];

test('the workflow starts the checks on an open pull request, and fails when it cannot tell whether they ran', posixOnly, () => {
  for (const step of steps) {
    const ok = runStep(step, { prs: 'OPEN', queriesFail: false });
    assert.equal(ok.status, 0, ok.output);
    // A run on another commit of the branch does not count: the head commit has none.
    assert.match(ok.calls, /gh workflow run ci\.yml/);
    assert.doesNotMatch(ok.calls, /pr create|port\.sh/);
    // A failed run list is not "no run": the job fails, and starts nothing.
    const failed = runStep(step, { prs: 'OPEN', queriesFail: true });
    assert.notEqual(failed.status, 0, `${step}: ${failed.output}`);
    assert.doesNotMatch(failed.calls, /workflow run/);
  }
});

test('a closed pull request ends the step for its release, after its branch is deleted too', posixOnly, () => {
  for (const step of steps) {
    for (const prs of ['CLOSED', 'MERGED', 'CLOSED MERGED']) {
      const out = runStep(step, { prs, queriesFail: false });
      assert.equal(out.status, 0, out.output);
      assert.match(out.output, /has a closed pull request/);
      assert.doesNotMatch(out.calls, /port\.sh|pr create|workflow run|issue/);
    }
  }
});

test("the port job opens an issue when the patch does not apply, and fails when it cannot tell whether one exists", posixOnly, () => {
  const ok = runStep(steps[0], { prs: '', queriesFail: false });
  assert.equal(ok.status, 0, ok.output);
  assert.match(ok.calls, /port\.sh 1\.2\.3[\s\S]*gh issue list[\s\S]*gh issue create/);
  // A failed issue list is not "an issue exists".
  const failed = runStep(steps[0], { prs: '', queriesFail: true });
  assert.notEqual(failed.status, 0, failed.output);
  assert.doesNotMatch(failed.output, /An issue for 1\.2\.3 exists/);
  assert.doesNotMatch(failed.calls, /issue create/);
});

const portSh = fileURLToPath(new URL('../../packages/next-turbopack-wasi/port.sh', import.meta.url));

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
  const run = (env: Record<string, string> = {}) => spawnSync('bash', [portSh, '1.0.1', repo], { encoding: 'utf8', env: { ...process.env, NEXT_TURBOPACK_WASI_PATCHES: patches, ...env } });
  // port.sh's worktree is gone once it exits: the checkout lists only itself.
  const worktrees = () => git('worktree', 'list', '--porcelain').match(/^worktree /gm)?.length;
  return { repo, patches, git, run, worktrees };
}

test('port.sh writes the newest patch as a diff of the release, and its commit, leaving the checkout as it was', posixOnly, () => {
  const { patches, git, run, worktrees } = portSetup();
  const out = run();
  assert.equal(out.status, 0, out.stderr);
  assert.match(readFileSync(join(patches, 'v1.0.1.patch'), 'utf8'), /\+fn b\(\) \{ wasi\(\) \}[\s\S]*new file mode[\s\S]*\+fn wasi\(\) \{\}/);
  assert.equal(readFileSync(join(patches, 'v1.0.1.commit'), 'utf8').trim(), git('rev-parse', 'HEAD').trim());
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(worktrees(), 1);
  // A release with a patch is not ported again.
  assert.equal(run().status, 2);
});

test("port.sh writes a patch build.sh applies, whatever the checkout's diff configuration", posixOnly, () => {
  const { patches, git, run } = portSetup();
  git('config', 'diff.noprefix', 'true');
  git('config', 'diff.mnemonicPrefix', 'true');
  git('config', 'color.diff', 'always');
  git('config', 'diff.external', 'false');
  git('config', 'diff.context', '0');
  const out = run();
  assert.equal(out.status, 0, out.stderr);
  const patch = readFileSync(join(patches, 'v1.0.1.patch'), 'utf8');
  assert.match(patch, /^diff --git a\/lib\.rs b\/lib\.rs\n[\s\S]*^--- a\/lib\.rs\n\+\+\+ b\/lib\.rs$/m);
  // Context lines, which a plain git apply needs: the unchanged first line.
  assert.match(patch, /^@@ -1,2 \+1,2 @@\n fn a\(\) \{\}\n-fn b\(\) \{\}$/m);
  assert.doesNotMatch(patch, /\x1b/);
  git('apply', '--check', join(patches, 'v1.0.1.patch'));
});

test('port.sh exits with 3 when the patch does not apply, and writes nothing', posixOnly, () => {
  const { patches, git, run, worktrees } = portSetup('diff --git a/lib.rs b/lib.rs\n--- a/lib.rs\n+++ b/lib.rs\n@@ -1 +1 @@\n-fn c() {}\n+fn d() {}\n');
  const out = run();
  assert.equal(out.status, 3, out.stderr);
  assert.match(out.stderr, /v1\.0\.0\.patch does not apply to Next\.js v1\.0\.1[\s\S]*lib\.rs/);
  assert.ok(!existsSync(join(patches, 'v1.0.1.patch')) && !existsSync(join(patches, 'v1.0.1.commit')));
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(worktrees(), 1);
});

test('port.sh removes what it wrote, and its worktree, when writing fails after the patch applied', posixOnly, () => {
  const { patches, git, run, worktrees } = portSetup();
  // The output's path leads nowhere: the write fails, for root too.
  symlinkSync(join(patches, 'missing', 'v1.0.1.patch'), join(patches, 'v1.0.1.patch'));
  const out = run();
  assert.ok(out.status !== 0 && out.status !== 3, `exit ${out.status}: a failed write is not "does not apply"`);
  // Nothing is left at either path, the link included (existsSync follows it, lstatSync does not).
  assert.throws(() => lstatSync(join(patches, 'v1.0.1.patch')), { code: 'ENOENT' });
  assert.ok(!existsSync(join(patches, 'v1.0.1.commit')));
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(worktrees(), 1);
});

test('port.sh removes its worktree even when removing what it wrote fails', posixOnly, () => {
  const { patches, git, run, worktrees } = portSetup();
  symlinkSync(join(patches, 'missing', 'v1.0.1.patch'), join(patches, 'v1.0.1.patch'));
  // An rm that always fails, ahead of the real one: the cleanup's removal fails, and the worktree's must run anyway.
  const bin = tempDir('port-sh-bin-');
  writeFileSync(join(bin, 'rm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const out = run({ PATH: `${bin}:${process.env.PATH}`, TMPDIR: tempDir('port-sh-tmp-') });
  assert.ok(out.status !== 0 && out.status !== 3, `exit ${out.status}`);
  assert.equal(git('status', '--porcelain'), '');
  assert.equal(worktrees(), 1);
});

test('port.sh never changes the checkout it was given, even one edited while it runs', posixOnly, () => {
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  for (const failWrite of [false, true]) {
    const { repo, patches, run, worktrees } = portSetup();
    if (failWrite) symlinkSync(join(patches, 'missing', 'v1.0.1.patch'), join(patches, 'v1.0.1.patch'));
    // Another process edits a tracked file of the checkout while port.sh applies the patch.
    const bin = tempDir('port-sh-bin-');
    writeFileSync(join(bin, 'git'), `#!/bin/sh\nfor a in "$@"; do [ "$a" = apply ] && printf 'edited\\n' > "$PORT_EDIT"; done\nexec ${JSON.stringify(realGit)} "$@"\n`, { mode: 0o755 });
    const out = run({ PATH: `${bin}:${process.env.PATH}`, PORT_EDIT: join(repo, 'lib.rs') });
    assert.equal(out.status === 0, !failWrite, out.stderr);
    assert.equal(readFileSync(join(repo, 'lib.rs'), 'utf8'), 'edited\n');
    assert.equal(worktrees(), 1);
  }
});
