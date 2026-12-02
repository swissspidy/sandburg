import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { BrowserContext, Frame } from 'playwright-core';
import { MAX_DOCUMENTS, RunState, recordDocuments, unwrap } from '../../src/orchestrator/run-state.ts';
import { AdapterError } from '../../src/host/types.ts';
import { projectFromFiles } from '../../src/project.ts';

// The errors a run reports have one shape: a phase that fails or times out records a
// SerializedError ({ name, message, code?, stack? }) in its PhaseRecord, and the run's Failure is
// classified from those.
const run = () => new RunState('run-1', projectFromFiles({ 'index.html': '<p>hi</p>' }, { name: 'p', path: '/p' }), { name: 'node', version: '1' }, false, 'chromium', true);

test('a phase that throws records the error with its name, message, code and stack, and rethrows it', async () => {
  const r = run();
  const err = Object.assign(new Error('npm ERR! 404 not found: left-pad'), { code: 'E404' });
  await assert.rejects(r.phase('install', 1000, () => Promise.reject(err)), err);
  const [phase] = r.phases;
  assert.equal(phase.name, 'install');
  assert.equal(phase.status, 'failed');
  assert.deepEqual({ ...phase.error, stack: undefined }, { name: 'Error', message: 'npm ERR! 404 not found: left-pad', code: 'E404', stack: undefined });
  assert.match(phase.error!.stack!, /npm ERR! 404/);
  assert.equal(r.infraError, null);
});

test('what a program throws that is not an Error, or a code that is not a string, is recorded as text', async () => {
  const r = run();
  await assert.rejects(r.phase('start', 1000, () => Promise.reject('exit 1')));
  await assert.rejects(r.phase('ready', 1000, () => Promise.reject(Object.assign(new TypeError('x is not a function'), { code: 42 }))));
  assert.deepEqual(r.phases[0].error, { name: 'Error', message: 'exit 1' });
  assert.equal(r.phases[1].error?.name, 'TypeError');
  assert.equal(r.phases[1].error?.code, undefined);
});

test('a phase past its deadline is a timeout, named PhaseTimeout, and never infra', async () => {
  const r = run();
  await assert.rejects(r.phase('ready', 20, () => new Promise(() => {})), { name: 'PhaseTimeout', message: 'ready did not finish within 20 ms' });
  assert.equal(r.phases[0].status, 'timeout');
  assert.equal(r.phases[0].error?.name, 'PhaseTimeout');
  assert.equal(r.infraError, null);
});

test('an error of the host page (an adapter error over RPC) keeps its name and code', async () => {
  const r = run();
  const error = new AdapterError('UNSUPPORTED', 'native addon');
  await assert.rejects(r.phase('mount', 1000, async () => unwrap({ ok: false, error: { name: error.name, message: error.message, code: error.code, stack: error.stack } })));
  assert.equal(r.phases[0].error?.name, 'AdapterError');
  assert.equal(r.phases[0].error?.code, 'UNSUPPORTED');
  assert.equal(r.phases[0].error?.message, 'native addon');
  assert.equal(unwrap({ ok: true, value: 7 }), 7);
});

test("the browser's failures are infra; the remaining phases are skipped, in order", async () => {
  const r = run();
  await r.phase('probe', 1000, async () => {});
  await assert.rejects(r.phase('load', 1000, () => Promise.reject(new Error('Target page, context or browser has been closed'))));
  assert.deepEqual(r.infraError, { phase: 'load', message: 'Target page, context or browser has been closed' });
  r.skipRemaining();
  assert.deepEqual(
    r.phases.map((p) => [p.name, p.status]),
    [['probe', 'ok'], ['load', 'failed'], ['mount', 'skipped'], ['install', 'skipped'], ['start', 'skipped'], ['ready', 'skipped'], ['checks', 'skipped'], ['dispose', 'skipped']],
  );
});

test("a server render error is the dev server's report on the page the run loads: the start's '/' (as the node runtime answers), with or without a trailing slash", async () => {
  const out = await mkdtemp(join(tmpdir(), 'sandburg-run-'));
  try {
    /** A run whose app started at `url`, then failed ready while its dev server logged `lines`. */
    const failure = async (url: string, lines: string[]) => {
      const r = run();
      r.appStarted(url);
      await assert.rejects(
        r.phase('ready', 1000, async () => {
          for (const line of lines) r.console.push({ source: 'host', type: 'log', text: `[runtime:stdout] ${line}` });
          throw new Error('app did not render after a console error: Failed to load resource: the server responded with a status of 500 (Server Error)');
        }),
      );
      const { failure } = await r.finish(out);
      return [failure?.class, failure?.rule];
    };
    const report = (path: string) => [`[request error] [GET] ${path}`, '  ✖ TypeError (500): Cannot read properties of undefined'];
    assert.deepEqual(await failure('/', report('/')), ['app-bug', 'server-render-error']);
    assert.deepEqual(await failure('/', report('/api/items')), ['unknown', 'unmatched']);
    assert.deepEqual(await failure('http://localhost:3000/app', report('/app/')), ['app-bug', 'server-render-error']);
    assert.deepEqual(await failure('/app/', report('/app?tab=2')), ['app-bug', 'server-render-error']);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});

test("past its cap a run still sees each live frame's latest document: an embed's reloads go first, then frames that are gone", () => {
  const r = run();
  const context = new EventEmitter();
  recordDocuments(context as unknown as BrowserContext, r);
  const frame = (detached = false) => ({ isDetached: () => detached }) as unknown as Frame;
  const navigate = (f: Frame, url: string, status = 200) =>
    context.emit('response', { request: () => ({ isNavigationRequest: () => true }), frame: () => f, url: () => url, status: () => status, headers: () => ({}) });
  const app = frame();
  const embed = frame();
  const latest = (f: Frame) => r.documents.filter((d) => d.frame === f).at(-1)?.url;
  // The app's cold start answers 500, then 200; an embed reloads without end; then the app's page answers 500.
  navigate(app, '/cold', 500);
  navigate(app, '/');
  for (let i = 0; i < MAX_DOCUMENTS; i++) navigate(embed, `/embed?${i}`);
  navigate(app, '/broken', 500);
  assert.equal(r.documents.length, MAX_DOCUMENTS);
  assert.deepEqual(r.documents.filter((d) => d.frame === app).map((d) => d.url), ['/cold', '/', '/broken']);
  assert.equal(latest(embed), `/embed?${MAX_DOCUMENTS - 1}`);
  // A document per frame: those of frames that are gone make room, and a live frame's never does.
  r.documents.length = 0;
  const gone = Array.from({ length: MAX_DOCUMENTS - 1 }, () => frame(true));
  navigate(app, '/');
  gone.forEach((f, i) => navigate(f, `/gone?${i}`));
  const late = frame();
  navigate(late, '/late');
  assert.equal(latest(app), '/');
  assert.equal(latest(late), '/late');
  assert.equal(r.documents.length, MAX_DOCUMENTS);
  const live = Array.from({ length: MAX_DOCUMENTS }, () => frame());
  r.documents.length = 0;
  live.forEach((f, i) => navigate(f, `/live?${i}`));
  navigate(frame(), '/over');
  assert.deepEqual(r.documents.map((d) => d.url), live.map((_, i) => `/live?${i}`));
});
