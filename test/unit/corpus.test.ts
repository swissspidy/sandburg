/** The fidelity corpus: scripts/corpus/generate.ts's output, generated here (it is not committed). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { corpusDrift, floatPins, writeCorpus, type AppMeta } from '../../scripts/corpus/generate.ts';

const corpus = await mkdtemp(join(tmpdir(), 'sandburg-corpus-'));
await writeCorpus(corpus, 232, 1);
process.on('exit', () => void rm(corpus, { recursive: true, force: true }));

test("a generated corpus is the generator's output; an app's file edited, removed or added is not", async () => {
  assert.equal(await corpusDrift(corpus), null);
  const latest = await mkdtemp(join(tmpdir(), 'sandburg-corpus-latest-'));
  try {
    await writeCorpus(latest, 3, 1, true);
    assert.equal(await corpusDrift(latest), null, '--latest, as _corpus.json records it');
    assert.match(await readFile(join(latest, '000-vite-react/package.json'), 'utf8'), /"\^/);
    await appendFile(join(latest, '000-vite-react/index.html'), ' ');
    assert.equal(await corpusDrift(latest), '000-vite-react/index.html: changed');
    await writeCorpus(latest, 3, 1, true);
    await rm(join(latest, '001-next-app/meta.json'));
    assert.equal(await corpusDrift(latest), '001-next-app/meta.json: missing');
    await writeCorpus(latest, 3, 1, true);
    await writeFile(join(latest, '002-vite-vanilla/extra.ts'), '');
    assert.equal(await corpusDrift(latest), "002-vite-vanilla/extra.ts: not the generator's");
    await rm(join(latest, '_corpus.json'));
    assert.equal(await corpusDrift(latest), 'no _corpus.json');
  } finally {
    await rm(latest, { recursive: true, force: true });
  }
});

test("the source check (src/source-check.ts) flags each corpus app's seeded syntax error and undeclared import, at its line, and nothing else", async () => {
  const { checkSourcesHere } = await import('../../src/source-check.ts');
  const { loadProject } = await import('../../src/project.ts');
  const { UNDECLARED } = await import('../../scripts/corpus/stacks.ts');
  const index = JSON.parse(await readFile(join(corpus, '_corpus.json'), 'utf8')) as { apps: AppMeta[] };
  const flagged: string[] = [];
  const expected: string[] = [];
  for (const { id } of index.apps) {
    const meta = JSON.parse(await readFile(join(corpus, id, 'meta.json'), 'utf8')) as AppMeta;
    const project = await loadProject(join(corpus, id));
    for (const f of await checkSourcesHere(project.files)) flagged.push(`${id} ${f.rule} ${f.file}:${f.line}${f.rule === 'undeclared-import' ? ` ${f.message}` : ''}`);
    // Where the generator seeded the app's fault: the line it wrote (v6's nanoid, v7's dayjs).
    const seeded = meta.fault === 'syntax' ? /^\s*const broken = ;$/ : meta.fault === 'undeclared-import' ? new RegExp(`^\\s*import .* from '(nanoid|${UNDECLARED})';$`) : null;
    if (!seeded) continue;
    for (const [file, content] of Object.entries(project.files).sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (typeof content !== 'string' || file === 'checks.spec.ts') continue;
      content.split('\n').forEach((line, i) => {
        const m = seeded.exec(line);
        if (m) expected.push(`${id} ${meta.fault === 'syntax' ? 'compile-error' : 'undeclared-import'} ${file}:${i + 1}${m[1] ? ` ${m[1]}` : ''}`);
      });
    }
  }
  assert.equal(expected.length, index.apps.filter((a) => a.fault === 'syntax' || a.fault === 'undeclared-import').length, 'one seeded line per such app');
  assert.deepEqual(flagged, expected);
});

test('--latest makes each exact version a caret range, the newest of its major; ranges and other specs stay as they are', () => {
  const pkg = JSON.stringify({ name: 'app', dependencies: { next: '15.5.4', react: '19.1.0', 'canvas-confetti': '^99.0.0', local: 'file:../lib' }, devDependencies: { typescript: '~6.0.2', vite: '8.3.8' }, scripts: { dev: 'next dev' } }, null, 2) + '\n';
  const floated = JSON.parse(floatPins(pkg));
  assert.deepEqual(floated.dependencies, { next: '^15.5.4', react: '^19.1.0', 'canvas-confetti': '^99.0.0', local: 'file:../lib' });
  assert.deepEqual(floated.devDependencies, { typescript: '~6.0.2', vite: '^8.3.8' });
  assert.deepEqual(floated.scripts, { dev: 'next dev' });
  assert.ok(floatPins(pkg).endsWith('}\n'));
});
