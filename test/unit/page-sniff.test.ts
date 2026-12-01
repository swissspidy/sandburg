/** pagePort's test for a page whose server sends no Content-Type (src/adapters/node/process.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeHtml, pagePortSettled, probeAnswer, sniffHtml, sniffMarkup } from '../../src/adapters/node/process.ts';

const enc = (s: string) => new TextEncoder().encode(s);

test('a body that starts as an HTML document does is a page', () => {
  for (const body of ['<!DOCTYPE html><html>', '\n  <html lang="en">', '﻿<!doctype html>\n', '<head><title>x</title>', '<!-- app -->\n<html>', '<!--app-->\n<html>']) assert.ok(looksLikeHtml(enc(body)), body);
});

test('JSON, text, XML or a fragment is not', () => {
  for (const body of ['{"ok":true}', 'Hello', '<?xml version="1.0"?><rss>', '<div>api</div>', '']) assert.ok(!looksLikeHtml(enc(body)), body);
});

test("a streamed body's first bytes decide only once they tell", () => {
  for (const part of ['', '  \n', '<', '<!do', '<!DOCTYPE htm', '<htm', '<html', '<!-']) assert.equal(sniffHtml(enc(part)), null, part);
  assert.equal(sniffHtml(enc('<!do' + 'ctype html>')), true);
  for (const part of ['{', '<d', '<?xml', 'He']) assert.equal(sniffHtml(enc(part)), false, part);
  assert.equal(sniffHtml(enc(' '.repeat(512))), false, 'whitespace only, up to the limit');
});

test("pagePort takes a port that sent no HTML once no process is starting, unless a port said it is no page", () => {
  const at = { now: 10_000, lastPort: 8_000, patience: 60_000, starting: 0 as number | null, startingSince: 8_500, notPage: false };
  assert.equal(pagePortSettled(at), true, '1 s after the last port and report, nothing starting');
  assert.equal(pagePortSettled({ ...at, startingSince: 9_500 }), false, 'a report less than 1 s ago');
  assert.equal(pagePortSettled({ ...at, starting: 1 }), false, 'a process still starting');
  assert.equal(pagePortSettled({ ...at, starting: null }), false, 'a runtime that does not report');
  // A port that answered JSON (or 404) is an API: its process may start the page's server later.
  assert.equal(pagePortSettled({ ...at, notPage: true }), false);
  // The patience ends any wait.
  assert.equal(pagePortSettled({ ...at, starting: 1, notPage: true, now: 68_001 }), true);
  assert.equal(pagePortSettled({ ...at, starting: 1, notPage: true, now: 68_000 }), false);
});

test("the head of an answer to pagePort's probe: the page, an API's, or the body tells", () => {
  const page = { page: true, notPage: false };
  const markup = { page: null, notPage: false };
  const other = { page: false, notPage: true };
  const text = { page: false, notPage: false };
  const sniff = { page: null, notPage: false };
  for (const [status, type, expected] of [
    // HTML by its Content-Type: the page if its body has markup (Express sends any string as text/html, #199).
    [200, 'text/html', markup],
    [200, 'text/html; charset=utf-8', markup],
    [200, 'TEXT/HTML', markup],
    [200, 'application/xhtml+xml', markup],
    [302, 'text/html', page],
    [200, 'application/json', other],
    [200, 'Application/JSON; charset=utf-8', other],
    [200, 'image/svg+xml', other],
    [200, 'text/plain', text],
    [200, 'Text/Plain; charset=utf-8', text],
    [200, undefined, sniff],
    [404, undefined, other],
    [500, 'text/html', other],
    [302, undefined, sniff],
    // A WebSocket-only server (ws, Vite's HMR server in middleware mode): neither the page nor an API.
    [426, 'text/plain', { page: false, notPage: false }],
  ] as const) assert.deepEqual(probeAnswer(status, type), expected, `${status} ${type}`);
});


test('a body sent as text/html is the page if it has markup, not if it is only text (#199)', () => {
  for (const body of ['<!doctype html><html>', '<h1>the page</h1>', '\n<div id="root"></div>', 'Hello <b>world</b>', '<!-- app -->', '</p>', '<input value="<">', "<a title='a > b'>x</a>"]) assert.equal(sniffMarkup(enc(body)), true, body);
  // Express's res.send('API server running (run npm run build to serve frontend).')
  for (const body of ['API server running (run npm run build to serve frontend).', 'a < b', 'API ready: a<b', 'x<y and', '<h1', '']) assert.equal(sniffMarkup(enc(body)), null, body);
  assert.equal(sniffMarkup(enc('<h1')), null, 'a tag split across chunks waits for its end');
  assert.equal(sniffMarkup(enc('<input value="<')), null, 'as does one split inside a quoted value');
  assert.equal(sniffMarkup(enc('<h1 class="x">')), true);
  assert.equal(sniffMarkup(enc('x'.repeat(512))), false, 'no markup, up to the limit');
});
