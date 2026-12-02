/** The command line's options as the session gets them (src/cli.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main, parseCommandLine, sessionOptions } from '../../src/cli.ts';
import { compareExitCode } from '../../src/compare/cli.ts';
import { untilStopped } from '../../src/stop-signals.ts';
import type { ComparePair, Rates } from '../../src/compare/compare.ts';
import { tempDir } from './temp-dir.ts';

const fixture = fileURLToPath(new URL('../../fixtures/vite-react-counter', import.meta.url));

const options = (...argv: string[]) => {
  const { values, positionals } = parseCommandLine(argv);
  return sessionOptions(values, positionals[0]);
};

test("the CLI's session leaves Playwright's signal listeners out: the CLI stops on signals itself", () => {
  assert.equal(options('run', 'app').handleSignals, false);
  assert.equal(options('compare', 'apps').handleSignals, false);
});

test("--no-browser-sandbox turns Chromium's OS sandbox off; without it, the session's default applies", () => {
  assert.equal(options('run', 'app', '--no-browser-sandbox').browserSandbox, false);
  assert.equal(options('batch', 'apps', '--no-browser-sandbox').browserSandbox, false);
  // Unset: SessionOptions' default (on, unless SANDBURG_NO_BROWSER_SANDBOX=1).
  assert.equal(options('run', 'app').browserSandbox, undefined);
  // --browser-sandbox asks for it even where the environment turns it off.
  assert.equal(options('run', 'app', '--browser-sandbox').browserSandbox, true);
  assert.throws(() => parseCommandLine(['run', 'app', '--browser-sandbox=no']));
});

test('batch starts the longest projects first unless --no-longest-first', () => {
  assert.equal(parseCommandLine(['batch', 'apps']).values['longest-first'], true);
  assert.equal(parseCommandLine(['batch', 'apps', '--no-longest-first']).values['longest-first'], false);
});

test('open shows its browser; run and batch do unless --headed', () => {
  assert.equal(options('open', 'app').headless, false);
  assert.equal(options('run', 'app').headless, true);
  assert.equal(options('run', 'app', '--headed').headless, false);
});

/** main(argv)'s exit code and what it printed to stderr. */
async function cli(...argv: string[]): Promise<{ code: number; stderr: string }> {
  const lines: string[] = [];
  const error = console.error;
  console.error = (...a: unknown[]) => lines.push(a.join(' '));
  try {
    return { code: await main(argv), stderr: lines.join('\n') };
  } finally {
    console.error = error;
  }
}

test('an unknown command or option value is a usage error (64), found before the browser starts', async () => {
  assert.deepEqual({ ...(await cli('frobnicate')), stderr: undefined }, { code: 64, stderr: undefined });
  assert.match((await cli('frobnicate', 'app')).stderr, /^unknown command: frobnicate\n/);
  assert.match((await cli('run', 'app', '--runtime', 'foo')).stderr, /^--runtime must be node$/);
  assert.equal((await cli('run', 'app', '--runtime', 'foo')).code, 64);
  assert.equal((await cli('compare', 'corpus', '--corpus', 'x')).code, 64);
  assert.equal((await cli('compare', 'corpus', '--reference', 'podman')).code, 64);
  // An option of one command given to another is not dropped without a word.
  assert.deepEqual(await cli('batch', 'corpus', '--save-files', 'db$').then((r) => [r.code, r.stderr]), [64, '--save-files: only for run, with a project directory']);
});

test('--parallel is a positive integer, digits only; anything else is a usage error (64)', async () => {
  for (const n of ['4abc', '1e3', '0x4', '2.5', '', ' 4', '0', '-1']) {
    assert.deepEqual(await cli('batch', 'corpus', `--parallel=${n}`).then((r) => [r.code, r.stderr]), [64, `--parallel must be a positive integer, not ${JSON.stringify(n)}`]);
  }
});

test('an argument a command does not take is a usage error (64), not dropped', async () => {
  for (const command of ['run', 'batch', 'open', 'snapshot', 'compare']) {
    const { code, stderr } = await cli(command, 'app', 'extra');
    assert.equal(code, 64);
    assert.match(stderr, new RegExp(`^${command}: unexpected argument "extra"\\n`));
  }
});

test("a project, checks file or directory that is not there is an error (2) on one line, and makes no run's directory", async () => {
  const dir = tempDir('sandburg-cli-');
  const out = join(dir, 'runs');
  const missing = join(dir, 'missing');
  for (const argv of [
    ['run', missing, '--out', out],
    ['open', `snapshot:${'0'.repeat(12)}`, '--store', join(dir, 'store'), '--out', out],
    ['run', fixture, '--checks', join(dir, 'nope.spec.ts'), '--out', out],
    ['run', fixture, '--checks', join(dir, 'nope.spec.ts'), '--checks-in', 'page', '--out', out],
    ['batch', missing, '--out', out],
    ['compare', missing],
    ['snapshot', missing, '--store', join(dir, 'store')],
  ]) {
    const { code, stderr } = await cli(...argv);
    assert.equal(code, 2, argv.join(' '));
    assert.match(stderr, /^error: [^\n]+$/, argv.join(' '));
  }
  assert.equal(existsSync(out), false);
  // A snapshot id that is not stored says so.
  assert.equal((await cli('snapshot', `snapshot:${'0'.repeat(64)}`, '--store', join(dir, 'store'))).stderr, `error: snapshot ${'0'.repeat(64)}: not found`);
  // A batch's --checks is not loaded up front (its projects may all have their own): what fails is the directory.
  assert.match((await cli('batch', missing, '--checks', join(dir, 'nope.spec.ts'), '--out', out)).stderr, /^error: ENOENT[^\n]*missing'$/);
});

test('compare exits 2 when nothing could be compared, else 0 whatever the apps did', () => {
  const pair = (browser: string, reference: string) => ({ browser: { status: browser }, reference: { status: reference } }) as unknown as ComparePair;
  const report = (n: number, pairs: ComparePair[]) => ({ overall: { n } as Rates, pairs });
  assert.equal(compareExitCode(report(2, [pair('failed', 'passed'), pair('error', 'failed')])), 0);
  assert.equal(compareExitCode(report(0, [pair('passed', 'error')])), 2, 'the reference judged no app');
  assert.equal(compareExitCode(report(2, [pair('error', 'passed'), pair('error', 'failed')])), 2, 'no browser run reached its checks');
  assert.equal(compareExitCode(report(2, [pair('passed', 'error'), pair('failed', 'error')])), 2, 'no reference run reached its checks');
});

/**
 * `sandburg compare` in a process of its own, without a browser or Docker: its session's browser runs
 * pass at once, and its reference's run mounts and installs (as Session.run does) on a docker CLI that
 * never answers `hang` (an image inspect: before anything exists; an exec, npm's install: once the
 * container and the project copy do), so it hangs. Says "hanging" (stderr) once it does. On Windows,
 * where a process cannot signal another (kill() ends it without running its handlers), and for
 * SIGBREAK (Windows' Ctrl-Break, which no other platform can send), the test names the signal on its
 * stdin and it is raised here, to the listeners compare installed.
 */
const HANGING_COMPARE = `
  import { compareCommand } from ${JSON.stringify(new URL('../../src/compare/cli.ts', import.meta.url).href)};
  import { dockerReference } from ${JSON.stringify(new URL('../../src/reference/docker.ts', import.meta.url).href)};
  import { loadProject } from ${JSON.stringify(new URL('../../src/project.ts', import.meta.url).href)};
  const { app, report, work, hang, raise, slowOpen } = JSON.parse(process.env.COMPARE_TEST);
  if (raise) process.stdin.on('data', (d) => { const signal = String(d).trim(); process.emit(signal, signal); });
  /** The run's container (docker run -d), found by its label (ps -aq) until it is removed (rm -f). */
  let container = false;
  const docker = (args) => {
    console.error('docker ' + args.slice(0, 3).join(' '));
    if (args[0] !== hang) {
      if (args[0] === 'run' && args[1] === '-d') container = true;
      if (args[0] === 'rm') container = false;
      return Promise.resolve(container && ((args[0] === 'run' && args[1] === '-d') || (args[0] === 'ps' && args[1] === '-aq')) ? 'cid\\n' : '');
    }
    console.error('hanging');
    // As the docker process it stands for, it keeps the process alive while it runs.
    return new Promise(() => setInterval(() => {}, 60_000));
  };
  const reference = dockerReference({ docker, workDir: work });
  const disposeAll = reference.disposeAll;
  reference.disposeAll = async () => {
    console.error('disposeAll');
    await disposeAll();
    // It takes a while: the exit waits for it.
    await new Promise((resolve) => setTimeout(resolve, 300));
    console.error('disposed');
  };
  const session = {
    browserSandbox: true,
    // With slowOpen, as a browser's launch: the test signals while it is under way.
    async open() {
      if (!slowOpen) return;
      console.error('opening');
      await new Promise((resolve) => setTimeout(resolve, 400));
      console.error('opened');
    },
    // As a browser's, it takes a while: what the batch does meanwhile (a report it would write) shows.
    async close() {
      await new Promise((resolve) => setTimeout(resolve, 500));
      console.error('session closed');
    },
    async run(path, options) {
      console.error('session run');
      const project = await loadProject(path);
      // A mount or install the signal's disposeAll cut short ends its run as an error result, as Session.run's does.
      const runtime = options.nodeRuntime?.();
      const failure = runtime ? await runtime.mount(project).then(() => runtime.install()).then(() => null, (e) => ({ class: 'infra', rule: 'infra-error', message: String(e) })) : null;
      return {
        runId: 'r', status: failure ? 'error' : 'passed', failure, checks: [],
        project: { name: project.name, path, framework: project.framework, snapshotId: 's' },
        runtime: { name: 'node', version: '1' }, network: { cacheHits: 0, cacheMisses: 0, blocked: [] }, timings: { totalMs: 1 },
      };
    },
  };
  await compareCommand([{ project: app, label: 'app' }], { report, parallel: 1, prewarm: false }, {}, {}, { reference, session: () => session });
  console.error('compare returned');
`;

const windows = process.platform === 'win32';
for (const [signal, code, hang] of [['SIGINT', 130, 'image'], ['SIGTERM', 143, 'image'], ['SIGHUP', 129, 'image'], ['SIGINT', 130, 'exec'], ['SIGBREAK', 149, 'exec']] as const) {
  test(`compare cut short by ${signal} (at docker ${hang}) removes the reference's runs, writes no report and exits ${code}`, { timeout: 120_000 }, async (t) => {
    const dir = tempDir('sandburg-compare-signal-');
    const app = join(dir, 'app');
    await mkdir(app);
    await writeFile(join(app, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
    // A Vite app as far as the reference's probe goes (by its config file), with nothing to install.
    await writeFile(join(app, 'vite.config.js'), 'export default {};');
    await writeFile(join(app, 'server.js'), `require('http').createServer((req, res) => res.end('<p>hi</p>')).listen(process.env.PORT || 3000);`);
    const report = join(dir, 'reports', 'fidelity');
    const work = join(dir, 'work');
    // Windows, and SIGBREAK anywhere: the child raises it (see HANGING_COMPARE).
    const raise = windows || signal === 'SIGBREAK';
    const child = spawn(process.execPath, ['--input-type=module', '-e', HANGING_COMPARE], {
      cwd: dir,
      env: { ...process.env, COMPARE_TEST: JSON.stringify({ app, report, work, hang, raise }) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Not left running (with its browser) by a test that fails waiting for it.
    t.after(() => child.kill('SIGKILL'));
    let stderr = '';
    /** The project copies there were as the signal was sent. */
    let copies: string[] | null = null;
    child.stderr.on('data', (d: Buffer) => {
      const was = stderr;
      stderr += d.toString();
      if (!was.includes('hanging\n') && stderr.includes('hanging\n')) {
        copies = existsSync(work) ? readdirSync(work) : [];
        if (raise) child.stdin.write(`${signal}\n`);
        else child.kill(signal);
      }
    });
    const [exit] = (await once(child, 'exit')) as [number | null];
    assert.equal(exit, code, stderr);
    assert.match(stderr, new RegExp(`${signal}: removing the reference's containers\\ndisposeAll\\n`));
    // Its run was disposed (its container looked up by its label and removed, once there is one), then the session closed.
    const removed = hang === 'exec' ? 'docker rm -f cid\n' : '';
    assert.match(stderr.slice(stderr.indexOf('disposeAll')), new RegExp(`docker ps -aq --filter\\n${removed}disposed\\nsession closed\\n`));
    // Its project copy, there once it mounted, is removed too.
    assert.equal(copies!.length, hang === 'exec' ? 1 : 0);
    assert.ok(!stderr.includes('compare returned'), stderr);
    assert.equal(existsSync(join(dir, 'reports')), false);
    assert.deepEqual(existsSync(work) ? readdirSync(work) : [], []);
  });
}

test('compare cut short while its browser launches closes the session once it has opened, writes no report and exits 130', { timeout: 60_000 }, async (t) => {
  const dir = tempDir('sandburg-compare-signal-');
  const app = join(dir, 'app');
  await mkdir(app);
  await writeFile(join(app, 'package.json'), JSON.stringify({ scripts: { dev: 'node server.js' } }));
  const report = join(dir, 'reports', 'fidelity');
  const child = spawn(process.execPath, ['--input-type=module', '-e', HANGING_COMPARE], {
    cwd: dir,
    env: { ...process.env, COMPARE_TEST: JSON.stringify({ app, report, work: join(dir, 'work'), hang: 'image', raise: windows, slowOpen: true }) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    const was = stderr;
    stderr += d.toString();
    if (!was.includes('opening\n') && stderr.includes('opening\n')) {
      if (windows) child.stdin.write('SIGINT\n');
      else child.kill('SIGINT');
    }
  });
  const [exit] = (await once(child, 'exit')) as [number | null];
  assert.equal(exit, 130, stderr);
  assert.match(stderr, /^opening\nSIGINT: removing the reference's containers\n/);
  // The session closed after its open finished, once, and compare started no run.
  assert.equal(stderr, "opening\nSIGINT: removing the reference's containers\ndisposeAll\ndisposed\nopened\nsession closed\n");
  assert.equal(existsSync(join(dir, 'reports')), false);
});

/**
 * A command's session (withSession) in a process of its own, without a browser: its session opens at
 * once and takes a while to close (it says "closing" when it starts to). Its run hangs (says
 * "hanging") until a signal, then fails as one a closed browser cuts short; with QUICK_RUN, it is done
 * at once. The test raises the signal named on its stdin, as above.
 */
const HANGING_RUN = `
  import { withSession } from ${JSON.stringify(new URL('../../src/cli.ts', import.meta.url).href)};
  process.stdin.on('data', (d) => { const signal = String(d).trim(); process.emit(signal, signal); });
  let closes = 0;
  const session = {
    browserSandbox: true,
    // With SLOW_OPEN, as a browser's launch: the test signals while it is under way.
    async open() {
      if (!process.env.SLOW_OPEN) return;
      console.error('opening');
      await new Promise((resolve) => setTimeout(resolve, 400));
      console.error('opened');
    },
    async close() {
      closes++;
      console.error('closing ' + closes);
      await new Promise((resolve) => setTimeout(resolve, 300));
      console.error('session closed ' + closes);
    },
  };
  await withSession({}, () => {
    console.error('hanging');
    if (process.env.QUICK_RUN) return Promise.resolve();
    return new Promise((resolve, reject) => {
      for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(signal, () => setTimeout(() => reject(new Error('the browser closed')), 50));
    });
  }, session);
  console.error('withSession returned');
`;

/** HANGING_RUN's exit code and stderr, with `signal` raised once its stderr has `at`. */
async function stopRun(t: { after(fn: () => void): void }, signal: string, at: string, env: Record<string, string> = {}): Promise<[number | null, string]> {
  const child = spawn(process.execPath, ['--input-type=module', '-e', HANGING_RUN], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  t.after(() => child.kill('SIGKILL'));
  let stderr = '';
  child.stderr.on('data', (d: Buffer) => {
    const was = stderr;
    stderr += d.toString();
    if (!was.includes(at) && stderr.includes(at)) child.stdin.write(`${signal}\n`);
  });
  const [exit] = (await once(child, 'exit')) as [number | null];
  return [exit, stderr];
}

for (const [signal, code] of [['SIGBREAK', 149], ['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]] as const) {
  test(`${signal} during a run stops it and closes the session's browser, once, then exits ${code}`, { timeout: 60_000 }, async (t) => {
    // The run it cut short failed: not the outcome, nor a second close.
    assert.deepEqual(await stopRun(t, signal, 'hanging\n'), [code, `hanging\n${signal}: closing the browser\nclosing 1\nsession closed 1\n`]);
  });
}

test('Ctrl-Break while the browser launches closes it once it has opened, then exits 149; the run does not start', { timeout: 60_000 }, async (t) => {
  assert.deepEqual(await stopRun(t, 'SIGBREAK', 'opening\n', { SLOW_OPEN: '1' }), [149, 'opening\nSIGBREAK: closing the browser\nopened\nclosing 1\nsession closed 1\n']);
});

test('Ctrl-Break while the session closes after its run waits for that close, without a second one, then exits 149', { timeout: 60_000 }, async (t) => {
  assert.deepEqual(await stopRun(t, 'SIGBREAK', 'closing 1\n', { QUICK_RUN: '1' }), [149, 'hanging\nclosing 1\nSIGBREAK: closing the browser\nsession closed 1\n']);
});

test("untilStopped gives the listeners it held back as they were: a once listener stays one", async () => {
  const fired: string[] = [];
  const once = () => fired.push('once');
  process.once('SIGBREAK', once);
  const before = process.rawListeners('SIGBREAK');
  try {
    assert.equal(await untilStopped(['SIGBREAK'], async () => {}, async () => 'done'), 'done');
    assert.deepEqual(process.rawListeners('SIGBREAK'), before);
    process.emit('SIGBREAK', 'SIGBREAK');
    process.emit('SIGBREAK', 'SIGBREAK');
    assert.deepEqual(fired, ['once']);
    assert.equal(process.listenerCount('SIGBREAK'), 0);
  } finally {
    process.off('SIGBREAK', once);
  }
});

test('an error that is not about the input (here: the store cannot be written) exits 2 with the error, not 1 as a failed check', async () => {
  const dir = tempDir('sandburg-cli-');
  // A file where the store's directory would be.
  await writeFile(join(dir, 'store'), '');
  const { code, stderr } = await cli('snapshot', fixture, '--store', join(dir, 'store'));
  assert.equal(code, 2);
  assert.match(stderr, /^error: Error: (ENOTDIR|EEXIST)[^\n]*\n\s+at /);
});
