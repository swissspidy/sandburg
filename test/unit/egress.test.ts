import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { EgressGateway, PACKUMENT_MAX_AGE_MS, isFresh, originMatcher, writeCache, type CachedResponse, type OriginMatcher } from '../../src/orchestrator/egress.ts';
import { tempDir } from './temp-dir.ts';

test('origin allowlist supports exact and wildcard origins', () => {
  const allowed = originMatcher(['https://esm.sh', 'https://*.example.org']);
  assert.ok(allowed('https://esm.sh'));
  assert.ok(allowed('https://abc-3000.cdn.example.org'));
  assert.ok(!allowed('https://example.org'), 'wildcard does not match the apex');
  assert.ok(!allowed('http://x.example.org'), 'scheme must match');
  assert.ok(!allowed('https://x.example.org:8443'), 'no custom ports');
  assert.ok(!allowed('https://evilexample.org'));
  assert.ok(!allowed('https://esm.sh.evil.com'));
  assert.ok(!allowed('http://esm.sh'));
});

test('cached npm package documents go stale; tarballs and other files do not', () => {
  const now = 1_000_000_000;
  const old = now - PACKUMENT_MAX_AGE_MS - 1;
  for (const url of ['https://registry.npmjs.org/exsolve', 'https://registry.npmjs.org/@nuxt%2fkit', 'https://registry.npmjs.org/@nuxt/kit']) {
    assert.equal(isFresh(url, old, now), false, url);
    assert.equal(isFresh(url, now - 1000, now), true, url);
  }
  for (const url of ['https://registry.npmjs.org/exsolve/-/exsolve-1.1.3.tgz', 'https://registry.npmjs.org/@nuxt/kit/-/kit-4.0.0.tgz', 'https://esm.sh/react@19']) {
    assert.equal(isFresh(url, 0, now), true, url);
  }
});

test('answers for one URL with different Accept headers are cached and fetched apart', async (t) => {
  // The registry answers the installer's accept with the abbreviated package document and an app's
  // fetch with the full one: the first to fill the cache must not answer the other, on disk or in flight.
  let upstream = 0;
  const server = createServer((req, res) => {
    upstream++;
    const abbreviated = (req.headers.accept ?? '').includes('application/vnd.npm.install-v1+json');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ kind: abbreviated ? 'abbreviated' : 'full' }));
  });
  server.on('clientError', (_err, socket) => socket.destroy());
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const proxy = { HTTPS_PROXY: process.env.HTTPS_PROXY, https_proxy: process.env.https_proxy };
  delete process.env.HTTPS_PROXY;
  delete process.env.https_proxy;
  const gw = new EgressGateway({ cacheDir: tempDir('sandburg-egress-'), offline: false });
  t.after(async () => {
    Object.assign(process.env, Object.fromEntries(Object.entries(proxy).filter(([, v]) => v !== undefined)));
    await gw.close();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const allowed = originMatcher([origin]);
  const fetchCached = (gw as unknown as { fetchCached(m: string, u: string, h: Record<string, string>, a: OriginMatcher): Promise<{ response: CachedResponse; hit: boolean }> }).fetchCached.bind(gw);
  const get = async (accept: string) => {
    const { response, hit } = await fetchCached('GET', `${origin}/react`, { 'user-agent': 'UA', accept }, allowed);
    return { kind: (JSON.parse(response.body.toString()) as { kind: string }).kind, hit };
  };
  const installer = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8';
  // In flight together, then from the cache.
  assert.deepEqual(await Promise.all([get('application/json'), get(installer)]), [{ kind: 'full', hit: false }, { kind: 'abbreviated', hit: false }]);
  assert.deepEqual(await get(installer), { kind: 'abbreviated', hit: true });
  assert.deepEqual(await get('application/json'), { kind: 'full', hit: true });
  // The same Accept, spaced or cased otherwise, is the same entry.
  assert.deepEqual(await get('Application/VND.npm.install-v1+json;q=1.0,  application/json;q=0.8'), { kind: 'abbreviated', hit: true });
  assert.equal(upstream, 2);
  // Parameter values are kept as sent: their case, and the spaces in a quoted one, can mean something.
  assert.deepEqual(await get('application/json; profile="https://example.org/A b"'), { kind: 'full', hit: false });
  assert.deepEqual(await get('Application/JSON;PROFILE = "https://example.org/A b"'), { kind: 'full', hit: true });
  assert.deepEqual(await get('application/json; profile="https://example.org/a b"'), { kind: 'full', hit: false });
  assert.deepEqual(await get('application/json; profile="https://example.org/Ab"'), { kind: 'full', hit: false });
  // A `,` or `;` in a quoted value does not split it.
  assert.deepEqual(await get('application/json; profile="x, y; z"'), { kind: 'full', hit: false });
  assert.deepEqual(await get('application/json;profile="x, y; z"'), { kind: 'full', hit: true });
  assert.equal(upstream, 6);
});

test('a request without an Accept header has the cache key it had before Accept was in it: a restored cache still answers offline', async () => {
  const cacheDir = tempDir('sandburg-egress-');
  const url = 'https://registry.npmjs.org/react/-/react-19.0.0.tgz';
  const key = createHash('sha256').update(`GET ${url}\nUA`).digest('hex');
  await writeCache(join(cacheDir, key.slice(0, 2), key), url, { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('tarball') });
  const gw = new EgressGateway({ cacheDir, offline: true });
  const fetchCached = (gw as unknown as { fetchCached(m: string, u: string, h: Record<string, string>, a: OriginMatcher): Promise<{ response: CachedResponse; hit: boolean }> }).fetchCached.bind(gw);
  const { response, hit } = await fetchCached('GET', url, { 'user-agent': 'UA' }, originMatcher(['https://registry.npmjs.org']));
  assert.equal(hit, true);
  assert.equal(response.body.toString(), 'tarball');
  // With an Accept header, the entry is another one: offline, a miss.
  await assert.rejects(fetchCached('GET', url, { 'user-agent': 'UA', accept: '*/*' }, originMatcher(['https://registry.npmjs.org'])), /offline mode/);
});

test('EgressGateway disposes upstream responses, tolerates cache write failure, retries failed upstreamContext, and cleans up temp files', async (t) => {
  const { readdirSync, writeFileSync } = await import('node:fs');
  const { request: playwrightRequest } = await import('playwright-core');
  // 1) Response disposal (across redirect + final hop) and delivery when cache write fails (cacheDir is a regular file).
  const blocker = join(tempDir('sandburg-egress-'), 'not-a-dir');
  writeFileSync(blocker, 'file');
  const gw = new EgressGateway({ cacheDir: blocker, offline: false });
  t.after(() => gw.close());
  let disposed = 0;
  let calls = 0;
  const fakeRes = (status: number, headers: Record<string, string>, body: string) => ({
    status: () => status,
    headers: () => headers,
    headersArray: () => Object.entries(headers).map(([name, value]) => ({ name, value })),
    body: async () => Buffer.from(body),
    dispose: async () => {
      disposed++;
    },
  });
  const fakeApi = {
    fetch: async () => {
      calls++;
      return calls === 1 ? fakeRes(302, { location: 'https://cdn.example.org/final' }, '') : fakeRes(200, { 'content-type': 'text/plain' }, 'ok');
    },
    dispose: async () => {},
  };
  let attempts = 0;
  t.mock.method(playwrightRequest, 'newContext', async () => {
    attempts++;
    if (attempts === 1) throw new Error('transient context failure');
    return fakeApi as unknown as Awaited<ReturnType<typeof playwrightRequest.newContext>>;
  });
  const fetchCached = (gw as unknown as { fetchCached(m: string, u: string, h: Record<string, string>, a: OriginMatcher): Promise<{ response: CachedResponse; hit: boolean }> }).fetchCached.bind(gw);
  const allowed = originMatcher(['https://cdn.example.org']);
  // First attempt rejects when newContext fails, second retries instead of sticking on a cached rejection.
  await assert.rejects(fetchCached('GET', 'https://cdn.example.org/start', {}, allowed), /transient context failure/);
  const { response, hit } = await fetchCached('GET', 'https://cdn.example.org/start', {}, allowed);
  assert.equal(hit, false);
  assert.equal(response.status, 200);
  assert.equal(response.body.toString(), 'ok');
  assert.equal(disposed, 2, 'both redirect hop and final response must be disposed');
  assert.equal(attempts, 2);

  // 2) writeCache cleans up its temp files when rename fails (destination .body is a directory).
  const dir = tempDir('sandburg-egress-tmp-');
  const target = join(dir, 'entry');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(`${target}.body`);
  await assert.rejects(writeCache(target, 'https://cdn.example.org/x', { status: 200, headers: {}, body: Buffer.from('abc') }));
  assert.deepEqual(readdirSync(dir), ['entry.body'], 'leftover temp files must be removed on failure');
});
