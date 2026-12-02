import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EgressGateway, PACKUMENT_MAX_AGE_MS, isFresh, originMatcher, type CachedResponse, type OriginMatcher } from '../../src/orchestrator/egress.ts';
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
});
