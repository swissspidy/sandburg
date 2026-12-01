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
