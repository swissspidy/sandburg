import { test } from 'node:test';
import assert from 'node:assert/strict';
import { terminalSafe } from '../../src/terminal.ts';

test('control characters a project could print are shown, not obeyed; line breaks and tabs stay', () => {
  // A path with an escape sequence (recolour, clear the screen), a carriage return and a C1 CSI.
  assert.equal(terminalSafe('app/\x1b[31mred\x1b[2J/route.go'), 'app/\\x1b[31mred\\x1b[2J/route.go');
  assert.equal(terminalSafe('ok\rFAIL'), 'ok\\x0dFAIL');
  assert.equal(terminalSafe('a\u009b2Jb\x7f\x00'), 'a\\u009b2Jb\\x7f\\x00');
  assert.equal(terminalSafe('line one\n\tline two'), 'line one\n\tline two');
  assert.equal(terminalSafe('ünïcødé ✓'), 'ünïcødé ✓');
});

test('JSON stays JSON: an escaped C1 character is the same string', () => {
  const json = JSON.stringify({ path: 'a\u009bb\x1bc' });
  assert.deepEqual(JSON.parse(terminalSafe(json)), { path: 'a\u009bb\x1bc' });
});
