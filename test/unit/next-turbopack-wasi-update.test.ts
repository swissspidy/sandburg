import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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
