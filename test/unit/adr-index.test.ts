import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// docs/adr: each ADR's header has the shape the others have, the numbers run without gaps, and the
// index (docs/adr/README.md) has a row for each with its title and the first word of its status.
const DIR = join(import.meta.dirname, '../../docs/adr');
const files = readdirSync(DIR).filter((f) => /^\d{4}-.*\.md$/.test(f)).sort();
const index = readFileSync(join(DIR, 'README.md'), 'utf8');
/** The index's rows, by number; a number that has two rows is an error (a Map would keep one silently). */
function indexRows(markdown: string) {
  const matched = [...markdown.matchAll(/^\| \[(\d{4})\]\(([^)]+)\) \| (.*) \| (.*) \|$/gm)];
  const repeated = matched.map((m) => m[1]).filter((n, i, all) => all.indexOf(n) !== i);
  if (repeated.length) throw new Error(`docs/adr/README.md: more than one row for ADR ${[...new Set(repeated)].join(', ')}`);
  return new Map(matched.map((m) => [m[1], { file: m[2], title: m[3], status: m[4] }]));
}
const rows = indexRows(index);

test('an index with two rows for one ADR is refused', () => {
  const row = '| [0001](0001-a.md) | A | Accepted |';
  assert.throws(() => indexRows(`${row}\n${row}\n`), /more than one row for ADR 0001/);
  assert.equal(indexRows(`${row}\n`).size, 1);
});

test('each ADR is NNNN-short-title.md, numbered after the last, with a title, a status and a date', () => {
  files.forEach((f, i) => assert.equal(f.slice(0, 4), String(i + 1).padStart(4, '0'), `${f}: the numbers run 0001, 0002, … without gaps or repeats`));
  for (const f of files) {
    const lines = readFileSync(join(DIR, f), 'utf8').split('\n');
    assert.match(lines[0], new RegExp(`^# ADR ${f.slice(0, 4)}: \\S`), `${f}: the first line is "# ADR ${f.slice(0, 4)}: Title"`);
    assert.ok(lines.slice(1, 8).some((l) => /^- Status: \S/.test(l)), `${f}: a "- Status: …" line under the title`);
    assert.ok(lines.slice(1, 8).some((l) => /^- Date: \d{4}-\d{2}-\d{2}$/.test(l)), `${f}: a "- Date: YYYY-MM-DD" line under the title`);
  }
});

test("docs/adr/README.md has a row for each ADR, with its title and its status's first word", () => {
  assert.deepEqual([...rows.keys()], files.map((f) => f.slice(0, 4)), 'one row per ADR, in order');
  for (const f of files) {
    const lines = readFileSync(join(DIR, f), 'utf8').split('\n');
    const row = rows.get(f.slice(0, 4))!;
    assert.equal(row.file, f, `${f}: the row links the file`);
    assert.equal(row.title, lines[0].replace(/^# ADR \d{4}: /, ''), `${f}: the row's title is the ADR's`);
    const status = lines.find((l) => l.startsWith('- Status: '))!.slice('- Status: '.length);
    assert.equal(row.status.split(/[ ;(,]/)[0], status.split(/[ ;(,]/)[0], `${f}: the row's status starts as the ADR's does`);
  }
});
