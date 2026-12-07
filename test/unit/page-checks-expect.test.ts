/**
 * The page checks' expect (src/page-checks/expect.ts) on values: a RegExp matches as Playwright's
 * does, on a fresh copy, so a /g or /y pattern's lastIndex never carries from one call or poll to
 * the next, and `ignoreCase` adds the i flag.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeExpect } from '../../src/page-checks/expect.ts';
import { matchesText, matchesUrl } from '../../src/page-checks/frame.ts';

test('a /g or /y pattern matches the same string on every call', () => {
  const expect = makeExpect(100);
  for (const re of [/todo/g, /my/y]) {
    expect('my todo list').toMatch(re);
    expect('my todo list').toMatch(re);
    assert.equal(re.lastIndex, 0);
  }
});

test('a polled .not with a /g pattern fails while the value keeps matching', async () => {
  const expect = makeExpect(300);
  const re = /error/g;
  await assert.rejects(expect.poll(() => 'Something went wrong: error 500').not.toMatch(re), { name: 'AssertionError' });
  assert.equal(re.lastIndex, 0);
});

test('matching leaves the caller\'s pattern as it was, and /y still anchors at the start', () => {
  const re = /b/gy;
  re.lastIndex = 1;
  assert.equal(matchesText('abc', re), false);
  assert.equal(re.lastIndex, 1);
  const url = /\/todos/g;
  assert.ok(matchesUrl('http://app.test/todos', url, 'http://app.test/'));
  assert.ok(matchesUrl('http://app.test/todos', url, 'http://app.test/'));
});

test('ignoreCase adds the i flag to a pattern, as Playwright does, without changing the caller\'s', () => {
  const re = /COUNT is \d/g;
  assert.equal(matchesText('count is 0', re), false);
  assert.equal(matchesText('count is 0', re, true), true);
  assert.equal(matchesText('count is 0', re, true), true);
  assert.equal(re.flags, 'g');
  assert.equal(re.lastIndex, 0);
});

test('deepEqual rejects cross-type comparisons, distinguishes array lengths with undefined, and handles invalid Dates', () => {
  const expect = makeExpect(100);
  expect(new Date(0)).not.toEqual({});
  expect(/a/).not.toEqual({});
  expect(new Map()).not.toEqual({});
  expect(new Set()).not.toEqual({});
  expect(new Date(Number.NaN)).toEqual(new Date(Number.NaN));
  expect([1, undefined]).not.toEqual([1]);
  expect([1, undefined]).toEqual([1, undefined]);
});

test('fromPage safely coerces malformed entries and bounds result count', async () => {
  const { fromPage } = await import('../../src/page-checks/index.ts');
  const malformed = fromPage({ results: [null, 42, { name: 'ok', status: 'passed', durationMs: 5 }] });
  assert.equal(malformed.length, 3);
  assert.equal(malformed[0].status, 'error');
  assert.equal(malformed[1].status, 'error');
  assert.equal(malformed[2].status, 'passed');
  const huge = fromPage({ results: Array.from({ length: 1_500 }, (_, i) => ({ name: `c${i}`, status: 'passed', durationMs: 1 })) });
  assert.equal(huge.length, 1_000);
});
