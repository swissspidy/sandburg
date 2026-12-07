/** The page's side of a runtime (src/adapters/node/process.ts): requests it forwards are always answered. */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { NodeProcess } from '../../src/adapters/node/process.ts';
import type { FromWorker } from '../../src/node-runtime/messages.ts';

Object.assign(globalThis, { location: { origin: 'https://sandbox.test', host: 'sandbox.test' }, document: { cookie: '' } });

/** A NodeProcess on a runtime worker that only takes messages (ended with the test), and what it hears back from it. */
function start(t: TestContext) {
  const sent: { type: string; id?: number }[] = [];
  const worker = { postMessage: (m: { type: string; id?: number }) => sent.push(m), terminate() {}, onmessage: null, onerror: null } as unknown as Worker;
  const proc = new NodeProcess({ files: {}, env: {}, installKey: null, nodeModules: null, log: () => {}, worker });
  t.after(() => proc.terminate());
  const from = (m: Partial<FromWorker>) => (worker.onmessage as (e: { data: unknown }) => void)({ data: m });
  const ask = () => {
    const got: string[] = [];
    const reply = { postMessage: (m: { type: string; message?: string }) => got.push(m.message ? `${m.type}: ${m.message}` : m.type), close: () => got.push('closed') };
    proc.request(3000, { method: 'GET', url: '/', headers: [], body: null }, reply);
    return got;
  };
  return { proc, from, ask, sent };
}

test('requests waiting when the runtime crashes or is stopped get an error, as do those sent after', (t) => {
  const crashed = start(t);
  crashed.from({ type: 'listening', port: 3000 });
  const first = crashed.ask();
  const second = crashed.ask();
  crashed.proc.fail(new Error('runtime worker error: boom\nat x'));
  for (const got of [first, second, crashed.ask()]) assert.deepEqual(got, ['error: the app crashed: runtime worker error: boom', 'closed']);
  assert.equal(crashed.proc.activity().inflight, 0);

  // A run's page stops its runtime while the service worker still sends it requests.
  const stopped = start(t);
  stopped.from({ type: 'listening', port: 3000 });
  const waiting = stopped.ask();
  stopped.proc.terminate();
  for (const got of [waiting, stopped.ask()]) assert.deepEqual(got, ['error: the app stopped', 'closed']);
  assert.equal(stopped.proc.activity().inflight, 0);
});

test('a request waiting when the program exits is left to the runtime (a child process may still answer it)', (t) => {
  const { proc, from, ask } = start(t);
  from({ type: 'listening', port: 3000 });
  const got = ask();
  from({ type: 'exit', code: 0 });
  assert.deepEqual(got, []);
  from({ type: 'response-full', id: 1, status: 200, statusText: 'OK', headers: [], body: new ArrayBuffer(0) });
  assert.deepEqual(got, ['full', 'closed']);
  assert.equal(proc.activity().inflight, 0);
});

test('a request that failed in the runtime closes its port', (t) => {
  const { proc, from, ask } = start(t);
  from({ type: 'listening', port: 3000 });
  const got = ask();
  from({ type: 'response-error', id: 1, message: 'socket hang up' });
  assert.deepEqual(got, ['error: socket hang up', 'closed']);
  assert.equal(proc.activity().inflight, 0);
});

test('a runtime that fails after its program exited answers new requests with an error at once', (t) => {
  const { proc, from, ask } = start(t);
  from({ type: 'listening', port: 3000 });
  from({ type: 'exit', code: 0 });
  // The page's compiler fails (browser.ts), after the program exited while a child process serves.
  proc.fail(new Error("the page's compiler failed: worker error"));
  assert.deepEqual(ask(), ["error: the app crashed: the page's compiler failed: worker error", 'closed']);
  assert.equal(proc.activity().inflight, 0);
});

test("a response for a request the page does not wait for (another runtime's, or one answered already) sets no cookie", (t) => {
  const { from, ask } = start(t);
  const doc = globalThis as unknown as { document: { cookie: string } };
  doc.document.cookie = '';
  from({ type: 'listening', port: 3000 });
  for (const id of [-42, 2]) {
    from({ type: 'response-start', id, status: 200, statusText: 'OK', headers: [['set-cookie', 'stray=1']] });
    from({ type: 'response-full', id, status: 200, statusText: 'OK', headers: [['set-cookie', 'stray=1']], body: new ArrayBuffer(0) });
  }
  assert.equal(doc.document.cookie, '');
  // The page's own request's still does.
  const got = ask();
  from({ type: 'response-full', id: 1, status: 200, statusText: 'OK', headers: [['set-cookie', 'mine=1; HttpOnly']], body: new ArrayBuffer(0) });
  assert.deepEqual(got, ['full', 'closed']);
  assert.equal(doc.document.cookie, 'mine=1');
});

test("a runtime that does not say what the app read is waited for no longer than asked, and not remembered after", async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { proc, from } = start(t);
  const unanswered = proc.projectReads([{ name: 'dayjs', from: 'src/a.ts' }], 3_000);
  assert.equal(proc.projectReadsWaiting, 1);
  t.mock.timers.tick(3_000);
  assert.equal(await unanswered, null);
  assert.equal(proc.projectReadsWaiting, 0);
  // An answer in time is the answer (the id is the one sent: the second asked).
  const answered = proc.projectReads([], 3_000);
  from({ type: 'project-reads', id: 2, reads: ['src/a.ts'], installed: [] });
  assert.deepEqual(await answered, { reads: ['src/a.ts'], installed: [] });
  assert.equal(proc.projectReadsWaiting, 0);
});

/** pagePort on a NodeProcess whose only server answers its probe with a text/html body that stays open after `body`. */
async function probeKeptOpen(t: TestContext, body: string) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] });
  const { proc, from, sent } = start(t);
  from({ type: 'listening', port: 3000 });
  const port = proc.pagePort(1_000);
  // Let pagePort send its probe.
  for (let i = 0; i < 10 && !sent.some((m) => m.type === 'request'); i++) await Promise.resolve();
  const probe = sent.find((m) => m.type === 'request')!;
  assert.ok(probe, 'the probe was sent');
  from({ type: 'response-start', id: probe.id, status: 200, statusText: 'OK', headers: [['content-type', 'text/html; charset=utf-8']] });
  from({ type: 'response-chunk', id: probe.id, chunk: new TextEncoder().encode(body) });
  await new Promise((resolve) => setImmediate(resolve));
  const cancels = () => sent.filter((m) => m.type === 'request-cancel');
  return { proc, from, port, probe, cancels };
}

test('pagePort gives up on a text/html answer that stays open without markup: the request is cancelled, not left in flight (#199)', async (t) => {
  const { proc, port, probe, cancels } = await probeKeptOpen(t, 'Loading');
  assert.equal(proc.activity().inflight, 1);
  t.mock.timers.tick(2_000);
  assert.deepEqual(cancels(), [{ type: 'request-cancel', id: probe.id }]);
  assert.equal(proc.activity().inflight, 0);
  // Not the page, but the only port: taken once the patience is over.
  t.mock.timers.tick(1_000);
  assert.equal(await port, 3000);
});

test('a probe decided before its answer ended cancels the request if it is still open SERVER_PROBE_MS later (#199)', async (t) => {
  for (const [body, page] of [
    ['<!doctype html><h1>the page</h1>', true],
    ['x'.repeat(512), false],
  ] as const) {
    await t.test(page ? 'markup' : '512 bytes without markup', async (t) => {
      const { proc, port, probe, cancels } = await probeKeptOpen(t, body);
      if (page) assert.equal(await port, 3000);
      // Decided, but the rest of the answer may still end by itself: not cancelled yet.
      assert.deepEqual(cancels(), []);
      assert.equal(proc.activity().inflight, 1);
      t.mock.timers.tick(2_000);
      assert.deepEqual(cancels(), [{ type: 'request-cancel', id: probe.id }]);
      assert.equal(proc.activity().inflight, 0);
      if (!page) {
        t.mock.timers.tick(1_000);
        assert.equal(await port, 3000);
      }
    });
  }
});

test("a probe's answer that ends by itself after the probe decided is not cancelled", async (t) => {
  const { proc, from, port, probe, cancels } = await probeKeptOpen(t, '<h1>the page</h1>');
  assert.equal(await port, 3000);
  from({ type: 'response-end', id: probe.id });
  assert.equal(proc.activity().inflight, 0);
  t.mock.timers.tick(2_000);
  assert.deepEqual(cancels(), []);
});

test('terminate and fail settle pending tree, cache, projectReads, stop and WebSocket waiters', async (t) => {
  const { proc } = start(t);
  const tree = proc.readTree('.*');
  const cache = proc.readCache(['.next'], { bytes: false });
  const reads = proc.projectReads([], 60_000);
  const stopped = proc.stop('SIGTERM', 60_000);
  const channel = new MessageChannel();
  const wsClosed = new Promise<{ type: string; code: number; wasClean: boolean }>((resolve) => {
    channel.port1.onmessage = (e) => resolve(e.data as { type: string; code: number; wasClean: boolean });
  });
  proc.connectWebSocket(3000, 'ws://localhost:3000/hmr', [], channel.port2);
  proc.terminate();
  await assert.rejects(tree, /stopped/);
  assert.equal(await cache, null);
  assert.equal(await reads, null);
  assert.equal(await stopped, false);
  const wsMsg = await wsClosed;
  assert.equal(wsMsg.type, 'close');
  assert.equal(wsMsg.code, 1006);
  assert.equal(wsMsg.wasClean, false);
  channel.port1.close();
  // Calls after terminate settle immediately without hanging.
  await assert.rejects(proc.readTree('.*'), /stopped/);
  assert.equal(await proc.readCache(['.next'], { bytes: false }), null);
  assert.equal(await proc.projectReads([]), null);
});
