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

test('deepEqual rejects cross-type comparisons, handles cross-realm built-ins, sparse arrays, and invalid Dates', async () => {
  const vm = await import('node:vm');
  const expect = makeExpect(100);
  expect(new Date(0)).not.toEqual({});
  expect(/a/).not.toEqual({});
  expect(new Map()).not.toEqual({});
  expect(new Set()).not.toEqual({});
  expect(new Date(Number.NaN)).toEqual(new Date(Number.NaN));
  expect([1, undefined]).not.toEqual([1]);
  expect([1, undefined]).toEqual([1, undefined]);
  // Sparse arrays must not match dense arrays with different values in either operand order.
  expect(Array(1)).not.toEqual([1]);
  expect([1]).not.toEqual(Array(1));
  expect(Array(1)).not.toEqual([undefined]);
  expect(Array(1)).toEqual(Array(1));
  // Cross-realm built-ins (such as values returned from app.evaluate() in the app iframe).
  expect(vm.runInNewContext('new Date(1234)')).toEqual(new Date(1234));
  expect(vm.runInNewContext('/abc/gi')).toEqual(/abc/gi);
  expect(vm.runInNewContext('new Map([["a", 1]])')).toEqual(new Map([['a', 1]]));
  expect(vm.runInNewContext('new Set([1, 2])')).toEqual(new Set([1, 2]));
  expect(vm.runInNewContext('new Date(0)')).not.toEqual({});
});

test('fromPage safely coerces malformed entries and reports overflow as a blocking error', async () => {
  const { fromPage } = await import('../../src/page-checks/index.ts');
  const malformed = fromPage({ results: [null, 42, { name: 'ok', status: 'passed', durationMs: 5 }] });
  assert.equal(malformed.length, 3);
  assert.equal(malformed[0].status, 'error');
  assert.equal(malformed[1].status, 'error');
  assert.equal(malformed[2].status, 'passed');
  const huge = fromPage({ results: Array.from({ length: 1_500 }, (_, i) => ({ name: `c${i}`, status: 'passed', durationMs: 1 })) });
  assert.equal(huge.length, 1_000);
  assert.equal(huge[998].status, 'passed');
  assert.equal(huge[999].status, 'error');
  assert.equal(huge[999].blocking, true);
  assert.match(huge[999].message ?? '', /1500/);
  assert.equal(new Set(huge.map((r) => r.id)).size, 1_000);
});
