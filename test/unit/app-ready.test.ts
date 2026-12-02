/** The ready phase's waits (src/orchestrator/app-ready.ts): when the app has rendered, and when to give up on it early. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { Frame } from 'playwright-core';
import { failFastOnAppError, failFastOnRuntimeFetch, failOnUndeclaredImport, relevantFindings, waitForRender, watchSources } from '../../src/orchestrator/app-ready.ts';
import { classify } from '../../src/classify.ts';
import type { SourceFinding } from '../../src/source-check.ts';
import type { RunState } from '../../src/orchestrator/run-state.ts';
import type { ConsoleEntry, PageError } from '../../src/types.ts';

/** What the waits read of a run. */
const runState = () => ({
  network: { failed: [] as { url: string; reason: string }[] },
  console: [] as Partial<ConsoleEntry>[],
  pageErrors: [] as Partial<PageError>[],
  documents: [] as { url: string; status: number; frame?: unknown; at?: number }[],
  sourceFindings: null as SourceFinding[] | null,
  // As RunState's, from all of `documents` (a test's are few).
  latestDocument(frame: unknown) {
    return this.documents.filter((d) => d.frame === frame).at(-1) ?? null;
  },
  serverErrorLoads(frame: unknown, url: string) {
    return this.documents.filter((d) => d.frame === frame && d.url === url && d.status >= 500).length;
  },
});
const asRun = (run: ReturnType<typeof runState>) => run as unknown as RunState;

/** How a promise has settled so far: its polls run on mocked timers, each when the test moves the clock. */
function watched(p: Promise<unknown>) {
  const state: { settled: 'pending' | 'resolved' | 'rejected'; error?: Error } = { settled: 'pending' };
  p.then(
    () => (state.settled = 'resolved'),
    (e: Error) => Object.assign(state, { settled: 'rejected', error: e }),
  );
  return state;
}
const turn = () => new Promise((r) => setImmediate(r));
/** Moves the mocked clock by `ms`, in steps of the waits' 100 ms polls, letting each poll finish. */
async function advance(t: TestContext, ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 100) {
    t.mock.timers.tick(Math.min(100, left));
    await turn();
  }
}

test('a runtime asset that fails to load in the browser fails the phase after a grace period; other failures do not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const allow = (origin: string) => origin === 'https://cdn.test';
  const phase = watched(failFastOnRuntimeFetch(new Promise(() => {}), asRun(run), allow));
  // Not the runtime's own origin, or not failed in the browser: ignored.
  run.network.failed.push({ url: 'https://elsewhere.test/a.js', reason: 'browser:net::ERR_FAILED' }, { url: 'https://cdn.test/b.js', reason: 'blocked' });
  await advance(t, 5_000);
  assert.equal(phase.settled, 'pending');
  run.network.failed.push({ url: 'https://cdn.test/runtime.wasm', reason: 'browser:net::ERR_CONNECTION_RESET' });
  await advance(t, 200); // seen at the next poll
  // The runtime may retry it for 3 s.
  await advance(t, 2_900);
  assert.equal(phase.settled, 'pending');
  await advance(t, 300);
  assert.equal(phase.settled, 'rejected');
  assert.equal(phase.error?.message, 'runtime asset failed to load: https://cdn.test/runtime.wasm (browser:net::ERR_CONNECTION_RESET)');
});

test('a rate limit or server error on a script fails the phase too; work that ends first is its result', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  run.console.push({ type: 'error', text: 'Failed to register a ServiceWorker: A bad HTTP response code (429) was received' });
  const phase = watched(failFastOnRuntimeFetch(new Promise(() => {}), asRun(run), () => false));
  await advance(t, 3_200);
  assert.match(phase.error?.message ?? '', /^runtime asset failed to load: Failed to register a ServiceWorker/);
  // Work that ends within the grace period.
  let finish!: (v: string) => void;
  const done = failFastOnRuntimeFetch(new Promise<string>((r) => (finish = r)), asRun(run), () => false);
  await advance(t, 1_000);
  finish('ready');
  assert.equal(await done, 'ready');
});

test('an app that throws and does not render within 2 s fails with its error; one that renders in time does not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run)));
  // Not the app's (the host page's own).
  run.pageErrors.push({ source: 'host', message: 'host' });
  await advance(t, 5_000);
  assert.equal(phase.settled, 'pending');
  run.pageErrors.push({ source: 'app', message: 'x is not defined' });
  await advance(t, 1_900);
  assert.equal(phase.settled, 'pending');
  await advance(t, 300);
  assert.equal(phase.error?.message, 'app threw before rendering: x is not defined');

  let rendered!: () => void;
  const late = watched(failFastOnAppError(new Promise<void>((r) => (rendered = r)), asRun(run)));
  await advance(t, 1_000);
  rendered();
  await advance(t, 2_000);
  assert.equal(late.settled, 'resolved');
});

test("a console error waits 8 s; noise, and a dev server's 503 loading page, are not the app failing", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  run.documents.push({ url: 'http://app.test/', status: 503 });
  run.console.push(
    { source: 'app', type: 'error', text: 'GET /favicon.ico 404' },
    { source: 'app', type: 'error', text: 'Failed to load resource: 503', url: 'http://app.test/' },
    { source: 'app', type: 'warning', text: 'deprecated' },
  );
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run)));
  await advance(t, 10_000);
  assert.equal(phase.settled, 'pending');
  run.console.push({ source: 'app', type: 'error', text: 'Failed to fetch dynamically imported module', url: 'http://app.test/src/main.ts' });
  await advance(t, 7_900);
  assert.equal(phase.settled, 'pending');
  await advance(t, 300);
  assert.equal(phase.error?.message, 'app did not render after a console error: Failed to fetch dynamically imported module (http://app.test/src/main.ts)');
});

test("what is logged while a dev server's loading page shows is the server's: not counted, and handed to the host", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  let loadingPage = true;
  let rendered!: () => void;
  const phase = watched(failFastOnAppError(new Promise<void>((r) => (rendered = r)), asRun(run), async () => loadingPage));
  run.pageErrors.push({ source: 'app', message: 'building' });
  run.console.push({ source: 'app', type: 'error', text: 'GET / 503' });
  await advance(t, 10_000);
  assert.equal(phase.settled, 'pending');
  loadingPage = false;
  rendered();
  await advance(t, 100);
  assert.equal(phase.settled, 'resolved');
  assert.deepEqual([run.pageErrors[0].source, run.console[0].source], ['host', 'host']);
});

test("a later error for the page that answered 503 is the app failing: Nuxt's 500 after its loading page", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  run.documents.push({ url: 'http://app.test/', status: 503 });
  run.console.push({ source: 'app', type: 'error', text: 'Failed to load resource: the server responded with a status of 503 (Service Unavailable)', url: 'http://app.test/' });
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run)));
  await advance(t, 10_000);
  assert.equal(phase.settled, 'pending');
  run.documents.push({ url: 'http://app.test/', status: 500 });
  run.console.push({ source: 'app', type: 'error', text: 'Failed to load resource: the server responded with a status of 500 (Vite Error)', url: 'http://app.test/' });
  await advance(t, 8_200);
  // The browser's console error for the page's own load is the server-error rule's (which checks again at its deadline).
  assert.equal(phase.error?.message, 'app did not render: its page answered HTTP 500 (http://app.test/)');
});

test("the app's page answering a server error fails the phase after 8 s, even when its frame shows the browser's error page (a 500 that refuses to be framed)", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  run.documents.push({ url: 'http://app.test/__sandburg/', status: 200 }, { url: 'http://app.test/', status: 503 });
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run)));
  await advance(t, 10_000);
  assert.equal(phase.settled, 'pending');
  run.documents.push({ url: 'http://app.test/', status: 500 });
  // What follows is the browser's error page's: noise.
  run.console.push({ source: 'app', type: 'error', text: "Refused to display 'http://app.test/' in a frame because it set 'X-Frame-Options' to 'deny'.", url: 'chrome-error://chromewebdata/' });
  await advance(t, 7_900);
  assert.equal(phase.settled, 'pending');
  await advance(t, 300);
  assert.equal(phase.error?.message, 'app did not render: its page answered HTTP 500 (http://app.test/)');
});

test("only the app's frame's page counts: not a frame the app embeds, nor the host page; and a page that recovers is not failing", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const app = {} as Frame;
  const embedded = {} as Frame;
  const host = {} as Frame;
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run), undefined, app));
  run.documents.push({ url: 'http://app.test/', status: 200, frame: app }, { url: 'http://widget.test/', status: 502, frame: embedded }, { url: 'http://app.test/__sandburg/', status: 500, frame: host });
  await advance(t, 10_000);
  assert.equal(phase.settled, 'pending');
  // What Chromium logs for the page's own failed load, beside its document.
  const failedLoad = () => run.console.push({ source: 'app', type: 'error', text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)', url: 'http://app.test/' });
  // A cold start's 500, then the page loads again and answers 200 before the grace period is up.
  run.documents.push({ url: 'http://app.test/', status: 500, frame: app });
  failedLoad();
  await advance(t, 4_000);
  run.documents.push({ url: 'http://app.test/', status: 200, frame: app });
  await advance(t, 6_000);
  assert.equal(phase.settled, 'pending');
  // One that stays: the app failing.
  run.documents.push({ url: 'http://app.test/', status: 500, frame: app });
  failedLoad();
  await advance(t, 8_200);
  assert.equal(phase.error?.message, 'app did not render: its page answered HTTP 500 (http://app.test/)');
});

test("after a cold start's 500, the app's own request to its page's URL that answers 500 still fails the phase (a POST: a server action, htmx, Turbo)", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const app = {} as Frame;
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run), undefined, app));
  // What Chromium 153 logs, in this order (Playwright's response and console events): the frame's page
  // answers 500, then 200 when loaded again, whose script then fetches the same URL with POST and gets a 500.
  const failedLoad = () => run.console.push({ source: 'app', type: 'error', text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)', url: 'http://app.test/' });
  run.documents.push({ url: 'http://app.test/', status: 500, frame: app, at: Date.now() });
  failedLoad();
  await advance(t, 1_000);
  run.documents.push({ url: 'http://app.test/', status: 200, frame: app, at: Date.now() });
  await advance(t, 1_000);
  failedLoad();
  await advance(t, 7_900);
  assert.equal(phase.settled, 'pending');
  await advance(t, 300);
  assert.equal(phase.error?.message, 'app did not render after a console error: Failed to load resource: the server responded with a status of 500 (Internal Server Error) (http://app.test/)');
});

test("after a cold start's 500, an error the 500 page logged itself gets its grace from the recheck, as the page is another one by then", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const app = {} as Frame;
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run), undefined, app));
  run.documents.push({ url: 'http://app.test/', status: 500, frame: app, at: Date.now() });
  // The error page's own script logs an error a second later, while the 500 waits to be checked
  // again; then the page loads again and answers 200 (at 6 s).
  await advance(t, 1_000);
  run.console.push({ source: 'app', type: 'error', text: 'Hydration failed: the error page', url: 'http://app.test/' });
  await advance(t, 5_000);
  run.documents.push({ url: 'http://app.test/', status: 200, frame: app, at: Date.now() });
  // The recheck at 8 s finds the page recovered: the error's grace runs from then (16 s), not from 0 s.
  await advance(t, 7_900);
  assert.equal(phase.settled, 'pending');
  await advance(t, 2_400);
  assert.equal(phase.error?.message, 'app did not render after a console error: Hydration failed: the error page (http://app.test/)');
});

test("each of the page's own 5xx loads accounts for one of Chromium's console errors for its URL, no more", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const app = {} as Frame;
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run), undefined, app));
  const failedLoad = (status: number) => run.console.push({ source: 'app', type: 'error', text: `Failed to load resource: the server responded with a status of ${status} (x)`, url: 'http://app.test/' });
  // The host page's report of the same URL (its own request) is not one of the app frame's.
  run.console.push({ source: 'host', type: 'error', text: 'Failed to load resource: the server responded with a status of 500 (x)', url: 'http://app.test/' });
  // Two cold-start 5xx loads, then a 200: their two console errors are the page's.
  run.documents.push({ url: 'http://app.test/', status: 502, frame: app });
  failedLoad(502);
  run.documents.push({ url: 'http://app.test/', status: 500, frame: app });
  failedLoad(500);
  run.documents.push({ url: 'http://app.test/', status: 200, frame: app });
  await advance(t, 10_000);
  assert.equal(phase.settled, 'pending');
  // A third is not.
  failedLoad(500);
  await advance(t, 8_200);
  assert.match(phase.error?.message ?? '', /^app did not render after a console error: Failed to load resource: .* 500 /);
});

test("without the app's frame, the host page's documents are left out", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  run.documents.push({ url: 'http://app.test/', status: 500 }, { url: 'http://app.test/__sandburg/', status: 200 });
  const phase = watched(failFastOnAppError(new Promise(() => {}), asRun(run)));
  await advance(t, 8_200);
  assert.equal(phase.error?.message, 'app did not render: its page answered HTTP 500 (http://app.test/)');
});

test("what bears on the app: findings in files its processes read, and undeclared imports of packages not installed where they are imported", () => {
  const syntax: SourceFinding = { rule: 'compile-error', file: 'src/a.ts', line: 1, column: 1, message: 'x' };
  const h3: SourceFinding = { rule: 'undeclared-import', file: 'server/api/hello.ts', line: 1, message: 'h3' };
  const faker: SourceFinding = { rule: 'undeclared-import', file: 'lib/report.js', line: 1, message: '@faker-js/faker' };
  const dayjs: SourceFinding = { rule: 'undeclared-import', file: 'src/a.ts', line: 2, message: 'dayjs' };
  // `installed` answers the undeclared imports in order: h3 (hoisted by npm), faker, dayjs.
  const answer = { reads: ['src/a.ts', 'server/api/hello.ts', 'package.json'], installed: [true, false, false] };
  assert.deepEqual(relevantFindings([syntax, h3, faker, dayjs], answer), [syntax, dayjs]);
  // A runtime that does not record reads: nothing bears on the app.
  assert.deepEqual(relevantFindings([syntax], { reads: null, installed: [] }), []);
  assert.deepEqual(relevantFindings([syntax], null), []);
  // pnpm's isolated layout: what npm hoisted (h3) is not installed for the app, unless pnpm hoists it publicly too.
  assert.deepEqual(relevantFindings([syntax, h3, faker, dayjs], answer, { manager: 'pnpm', publicHoist: [] }), [syntax, h3, dayjs]);
  assert.deepEqual(relevantFindings([syntax, h3, faker, dayjs], answer, { manager: 'pnpm', publicHoist: ['h3'] }), [syntax, dayjs]);
  // Only what npm installed: a pattern does not make an absent package (dayjs) installed.
  assert.deepEqual(relevantFindings([syntax, h3, faker, dayjs], answer, { manager: 'pnpm', publicHoist: ['*'] }), [syntax, dayjs]);
});

test("with pnpm's isolated layout, an undeclared import in a file the app read fails the ready phase as Node's error, which classifies as an undeclared import", async () => {
  const scheduler: SourceFinding = { rule: 'undeclared-import', file: 'app/page.tsx', line: 1, message: 'scheduler' };
  const syntax: SourceFinding = { rule: 'compile-error', file: 'app/old.tsx', line: 3, column: 1, message: 'x' };
  const unread: SourceFinding = { rule: 'undeclared-import', file: 'app/other/page.tsx', line: 2, message: 'dayjs' };
  const reads = ['app/page.tsx', 'app/old.tsx'];
  const asked: SourceFinding[][] = [];
  const relevant = async (found: SourceFinding[]) => (asked.push(found), relevantFindings(found, { reads, installed: found.map(() => true) }, { manager: 'pnpm', publicHoist: [] }));
  const run = runState();
  const error = await failOnUndeclaredImport(asRun(run), { manager: 'pnpm', publicHoist: [] }, Promise.resolve([syntax, scheduler, unread]), relevant).then(() => null, (e: Error) => e);
  assert.match(error?.message ?? '', /^Cannot find package 'scheduler' imported from app\/page\.tsx:1: the project installs with pnpm/);
  // Only undeclared imports are matched: the app rendered, so a file that does not parse is not its problem here.
  assert.deepEqual(asked, [[scheduler, unread]]);
  assert.deepEqual(run.sourceFindings, [scheduler]);
  const failure = classify({
    probe: { verdict: 'supported' },
    phases: [{ name: 'ready', status: 'failed', durationMs: 1, error: { name: 'Error', message: error!.message } }],
    checks: [],
    pageErrors: [],
    infraError: null,
    declaredDependencies: ['next', 'react', 'react-dom'],
  });
  assert.deepEqual([failure?.class, failure?.phase, failure?.rule, failure?.message], ['app-bug', 'ready', 'undeclared-import', 'imports undeclared package "scheduler"']);
  // Nothing the app read: the phase goes on.
  const quiet = runState();
  await failOnUndeclaredImport(asRun(quiet), { manager: 'pnpm', publicHoist: [] }, Promise.resolve([unread, syntax]), relevant);
  assert.equal(quiet.sourceFindings, null);
  // The error says which layout: Yarn's Plug'n'Play, a Bun workspace.
  for (const [manager, says] of [['yarn', "Yarn's Plug'n'Play"], ['bun', 'a Bun workspace']] as const) {
    const e = await failOnUndeclaredImport(asRun(runState()), { manager, publicHoist: [] }, Promise.resolve([scheduler]), relevant).then(() => null, (x: Error) => x);
    assert.ok(e?.message.startsWith("Cannot find package 'scheduler' imported from app/page.tsx:1: ") && e.message.includes(says), String(e?.message));
  }
});

test("the sources are checked once, after 20 s without the app rendering, and what bears on the app is kept, matched again every 2 s, until the phase is over; it never fails the phase", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const found: SourceFinding = { rule: 'undeclared-import', file: 'lib/report.js', line: 1, message: '@faker-js/faker' };
  let checks = 0;
  let matched = 0;
  let reads = ['server.js'];
  const relevant = async (f: SourceFinding[]) => (matched++, relevantFindings(f, { reads, installed: f.map(() => false) }));
  const over = new AbortController();
  let told: AbortSignal | null = null;
  watchSources(asRun(run), async (signal) => ((told = signal), checks++, [found]), relevant, over.signal);
  await advance(t, 19_900);
  assert.deepEqual([checks, run.sourceFindings], [0, null]);
  await advance(t, 200);
  assert.deepEqual([checks, matched, run.sourceFindings], [1, 1, []]);
  // A route that imports it runs: the file is read, and it bears on the app (at the next match).
  reads = ['server.js', 'lib/report.js'];
  await advance(t, 2_000);
  assert.deepEqual(run.sourceFindings, [found]);
  // The phase is over (it timed out, or the app rendered): the check is told (it is stopped if still running),
  // no more matching, and the check is not run again.
  assert.equal(told!.aborted, false);
  over.abort();
  assert.equal(told!.aborted, true);
  const after = matched;
  await advance(t, 30_000);
  assert.deepEqual([checks, matched], [1, after]);
});

test("what the runtime says after the phase is over is not kept: the findings stay as they were when it ended", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const run = runState();
  const found: SourceFinding = { rule: 'compile-error', file: 'src/a.ts', line: 1, column: 1, message: 'x' };
  let answer!: (f: SourceFinding[]) => void;
  const over = new AbortController();
  watchSources(asRun(run), async () => [found], () => new Promise((r) => (answer = r)), over.signal);
  await advance(t, 20_100);
  // The phase ends while the runtime is still being asked; its answer comes after.
  over.abort();
  answer([found]);
  await advance(t, 5_000);
  assert.equal(run.sourceFindings, null);
});

test('an app that renders within 20 s never has its sources checked; a check that finds nothing, or fails, leaves nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let checks = 0;
  const relevant = async (f: SourceFinding[]) => f;
  const quick = new AbortController();
  watchSources(asRun(runState()), async () => (checks++, []), relevant, quick.signal);
  await advance(t, 19_000);
  quick.abort();
  await advance(t, 30_000);
  assert.equal(checks, 0);
  for (const check of [async () => [] as SourceFinding[], () => Promise.reject(new Error('esbuild'))]) {
    const run = runState();
    const over = new AbortController();
    watchSources(asRun(run), check, relevant, over.signal);
    await advance(t, 30_000);
    assert.deepEqual(run.sourceFindings, []);
    over.abort();
  }
});

/**
 * A frame whose render checks answer `states` in turn ('rendered', 'waiting', 'error': the browser's
 * error page), then 'waiting'; its tab closes after 10 checks (a backstop: a wait that does not end fails).
 */
function frame(states: ('rendered' | 'waiting' | 'error')[], { detached = (): boolean => false } = {}) {
  let url = 'http://app.test/';
  const checks: string[] = [];
  const waits: unknown[] = [];
  const f = {
    isDetached: detached,
    page: () => ({ isClosed: () => checks.length >= 10 }),
    url: () => url,
    waitForFunction: async (_fn: unknown, _arg: unknown, options: unknown) => {
      waits.push(options);
      const state = states.shift() ?? 'waiting';
      checks.push(state);
      url = state === 'error' ? 'chrome-error://chromewebdata/' : 'http://app.test/';
      if (state !== 'rendered') throw new Error('timed out');
    },
  };
  return { frame: f as unknown as Frame, checks, waits };
}

test('an app is ready once its frame renders; the browser\'s error page is loaded again at once, a loading page every 5 tries', async () => {
  const reloads: number[] = [];
  const a = frame(['error', 'waiting', 'waiting', 'waiting', 'waiting', 'waiting', 'rendered']);
  await waitForRender(a.frame, undefined, async () => reloads.push(a.checks.length));
  assert.equal(a.checks.length, 7);
  // After the error page (try 1), and after try 5: each try a second long, checked every 100 ms.
  assert.deepEqual(reloads, [1, 5]);
  assert.deepEqual(new Set(a.waits.map((w) => JSON.stringify(w))), new Set([JSON.stringify({ polling: 100, timeout: 1_000 })]));
  // A render while the dev server's loading page shows is not the app.
  let loading = 2;
  const b = frame(['rendered', 'rendered', 'rendered']);
  await waitForRender(b.frame, undefined, undefined, () => loading-- > 0);
  assert.equal(b.checks.length, 3);
});

test('the host page is asked first; a frame that is gone ends the wait', async () => {
  const a = frame([]);
  await waitForRender(a.frame, '#root', undefined, () => false, async () => true);
  assert.deepEqual(a.checks, []);
  // One that fails: the frame is checked.
  const b = frame(['rendered']);
  await waitForRender(b.frame, undefined, undefined, undefined, () => Promise.reject(new Error('no host')));
  assert.deepEqual(b.checks, ['rendered']);
  let tries = 0;
  const gone = frame([], { detached: () => ++tries > 2 });
  await assert.rejects(waitForRender(gone.frame), /the app frame is gone/);
  assert.equal(gone.checks.length, 2);
  // The phase ended (it failed, and `open` keeps the tab): the wait ends without loading the app again.
  const over = new AbortController();
  const reloads: number[] = [];
  const held = frame(['error', 'error', 'error'], { detached: () => (held.checks.length === 1 && over.abort(), false) });
  await assert.rejects(waitForRender(held.frame, undefined, async () => reloads.push(held.checks.length), undefined, undefined, over.signal), /the ready phase is over/);
  assert.deepEqual([held.checks.length, reloads], [1, [1]]);
});
