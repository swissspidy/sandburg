import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createVisualInspectorController,
  DEFAULT_INSPECTOR_CATEGORIES,
  DEFAULT_INSPECTOR_HOST_ID,
  DEFAULT_INSPECTOR_LABEL,
  normalizeInspectorCategories,
  normalizeInspectorFindings,
} from '../../src/inspector/index.ts';
import {
  createCodeExplorer,
  DEFAULT_CODE_EXPLORER_CATEGORIES,
} from '../../src/code-explorer/index.ts';
import {
  DEFAULT_PREVIEW_CONFIG,
  normalizeBasePath,
  previewPassPrefixes,
  resolvePreviewConfig,
} from '../../src/preview-ui/index.ts';
import { buildPreviewUi } from '../../scripts/preview-ui.ts';
import { tempDir } from './temp-dir.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

test('normalizeInspectorCategories returns defaults when omitted or empty', () => {
  assert.deepEqual(normalizeInspectorCategories(), DEFAULT_INSPECTOR_CATEGORIES);
  assert.deepEqual(normalizeInspectorCategories([]), DEFAULT_INSPECTOR_CATEGORIES);
  assert.deepEqual(
    normalizeInspectorCategories([{ id: 'all', label: 'All' }, { id: '  ', label: 'Blank' }]),
    DEFAULT_INSPECTOR_CATEGORIES,
  );
});

test('normalizeInspectorCategories trims, deduplicates, strips "all", and falls back label to id', () => {
  assert.deepEqual(
    normalizeInspectorCategories([
      { id: 'all', label: 'Ignored' },
      { id: ' lint ', label: ' Lint ' },
      { id: 'modernity', label: 'Modernity' },
      { id: 'lint', label: 'Duplicate' },
      { id: 'custom', label: '  ' },
    ]),
    [
      { id: 'lint', label: 'Lint' },
      { id: 'modernity', label: 'Modernity' },
      { id: 'custom', label: 'custom' },
    ],
  );
});

test('resolvePreviewConfig supplies generic defaults and merges host overrides cleanly', () => {
  const defaults = resolvePreviewConfig();
  assert.deepEqual(defaults, DEFAULT_PREVIEW_CONFIG);
  assert.equal(defaults.brand, 'Sandburg');
  assert.equal(defaults.title, 'Sandburg Preview');
  assert.equal(defaults.apiBase, '/_sandburg_preview/api');
  assert.equal(defaults.vendorBase, '/_sandburg_preview/vendor/sandburg');
  assert.equal(defaults.inspector.hostId, DEFAULT_INSPECTOR_HOST_ID);
  assert.equal(defaults.inspector.label, DEFAULT_INSPECTOR_LABEL);
  assert.deepEqual(defaults.features, { findings: true, gitProxy: true });

  const custom = resolvePreviewConfig({
    brand: 'Acme',
    title: 'Acme Preview',
    apiBase: '/_acme/api///',
    vendorBase: '/_acme/vendor/sandburg/',
    inspector: {
      hostId: 'acme-inspector-root',
      label: 'Acme inspector controls',
      categories: [
        { id: 'lint', label: 'Lint' },
        { id: 'modernity', label: 'Modernity' },
      ],
    },
    features: {
      findings: false,
    },
  });
  assert.equal(custom.brand, 'Acme');
  assert.equal(custom.title, 'Acme Preview');
  assert.equal(custom.apiBase, '/_acme/api');
  assert.equal(custom.vendorBase, '/_acme/vendor/sandburg');
  assert.equal(custom.inspector.hostId, 'acme-inspector-root');
  assert.equal(custom.inspector.label, 'Acme inspector controls');
  assert.deepEqual(custom.inspector.categories, [
    { id: 'lint', label: 'Lint' },
    { id: 'modernity', label: 'Modernity' },
  ]);
  assert.deepEqual(custom.features, { findings: false, gitProxy: true });
});

test('createVisualInspectorController tracks backend findings and state before mount', () => {
  const states: number[] = [];
  const controller = createVisualInspectorController({
    frameEl: {} as HTMLIFrameElement,
    onStateChange: (s) => states.push(s.totalCount),
  });

  assert.equal(controller.mount(), false);
  controller.setBackendFindings({
    findings: [
      {
        id: 'f1',
        category: 'lint',
        severity: 'error',
        rule_id: 'no-unused-vars',
        title: 'Unused variable',
        message: 'x is never used',
      },
      {
        id: 'f2',
        category: 'accessibility',
        severity: 'warning',
        rule_id: 'img-alt',
        title: 'Missing alt',
        message: 'Add alt text',
      },
    ],
  });

  const state = controller.getState();
  assert.equal(state.totalCount, 2);
  assert.equal(state.errorCount, 1);
  assert.equal(state.warningCount, 1);
  assert.equal(state.enabled, true);
  controller.toggleEnabled();
  assert.equal(controller.getState().enabled, false);
  assert.ok(states.includes(2));
});

test('code-explorer exports default categories and factory function', () => {
  assert.equal(typeof createCodeExplorer, 'function');
  assert.deepEqual(DEFAULT_CODE_EXPLORER_CATEGORIES, DEFAULT_INSPECTOR_CATEGORIES);
});

test('preview-ui static files reference relative subpath assets with no hardcoded app branding', () => {
  const indexHtml = readFileSync(join(ROOT, 'src/preview-ui/index.html'), 'utf8');
  assert.match(indexHtml, /href="\.\.\/code-explorer\/styles\.css"/);
  assert.match(indexHtml, /href="\.\/styles\.css"/);
  assert.match(indexHtml, /src="\.\/app\.mjs"/);

  const appMjs = readFileSync(join(ROOT, 'src/preview-ui/app.mjs'), 'utf8');
  assert.match(appMjs, /from '\.\.\/inspector\/index\.js'/);
  assert.match(appMjs, /from '\.\.\/code-explorer\/index\.js'/);
  assert.match(appMjs, /from '\.\/index\.js'/);
  assert.match(appMjs, /__SANDBURG_PREVIEW_CONFIG__/);
});

test('resolvePreviewConfig keeps omitted or blank bases on the defaults, and a root base at the root', () => {
  for (const blank of [undefined, '', '   ']) {
    const config = resolvePreviewConfig({ apiBase: blank, vendorBase: blank });
    assert.equal(config.apiBase, DEFAULT_PREVIEW_CONFIG.apiBase, JSON.stringify(blank));
    assert.equal(config.vendorBase, DEFAULT_PREVIEW_CONFIG.vendorBase, JSON.stringify(blank));
  }
  assert.equal(normalizeBasePath(' '), null);
  assert.equal(normalizeBasePath(42), null);
  assert.equal(normalizeBasePath('/'), '');
  assert.equal(normalizeBasePath('//'), '');
  assert.equal(normalizeBasePath('/x/'), '/x');

  const root = resolvePreviewConfig({ apiBase: '/', vendorBase: ' / ' });
  assert.equal(root.apiBase, '');
  assert.equal(root.vendorBase, '');
  // The shell joins `${apiBase}/targets`: at the root that is /targets, not //targets.
  assert.equal(`${root.apiBase}/targets`, '/targets');
});

test('resolvePreviewConfig refuses an API or vendor base under /app, which the service worker gives to the app', () => {
  for (const apiBase of ['/app', '/app/', '/app/api']) {
    assert.throws(() => resolvePreviewConfig({ apiBase }), /apiBase "\/app(\/api)?" is under \/app/);
  }
  assert.throws(() => resolvePreviewConfig({ vendorBase: '/app/vendor' }), /vendorBase "\/app\/vendor" is under \/app/);
  // Paths that only start with the same letters are not under /app.
  assert.equal(resolvePreviewConfig({ apiBase: '/apps/api' }).apiBase, '/apps/api');
  assert.equal(resolvePreviewConfig({ apiBase: '/application' }).apiBase, '/application');
});

test('previewPassPrefixes leaves the API and the vendored files to the host, and never all of / at the root', () => {
  assert.deepEqual(previewPassPrefixes(resolvePreviewConfig({ apiBase: '/_acme/api', vendorBase: '/_acme/vendor' })), [
    '/_acme/api/',
    '/_acme/vendor/',
  ]);
  const root = previewPassPrefixes(resolvePreviewConfig({ apiBase: '/', vendorBase: '/' }));
  assert.ok(!root.includes('/'), 'a root base must not pass every path: the app has absolute URLs of its own');
  assert.deepEqual(root, ['/targets', '/target/', '/git', '/browser-runtime/', '/inspector/', '/code-explorer/', '/preview-ui/']);
});

test('normalizeInspectorFindings keeps valid records, counts the others, and bounds their text', () => {
  const valid = {
    id: 'f1',
    category: 'lint',
    severity: 'error',
    rule_id: 'no-unused-vars',
    title: 'Unused variable',
    message: 'x'.repeat(10_000),
    file_path: 'src/a.ts',
    line: 3,
    selectors: ['#a', 7, 'b'.repeat(600)],
  };
  const { findings, invalidCount } = normalizeInspectorFindings([
    valid,
    null,
    'text',
    { ...valid, id: 'f2', severity: 'fatal' },
    { ...valid, id: 'f3', title: undefined },
    { ...valid, id: 'f4', message: undefined, line: -1, file_path: 9 },
  ]);
  assert.equal(invalidCount, 4);
  assert.deepEqual(findings.map((f) => f.id), ['f1', 'f4']);
  assert.ok(findings[0].message.length <= 4001);
  assert.deepEqual(findings[0].selectors, ['#a']);
  assert.equal(findings[1].message, '');
  assert.equal(findings[1].line, null);
  assert.equal(findings[1].file_path, null);
  assert.deepEqual(normalizeInspectorFindings(undefined), { findings: [], invalidCount: 0 });
});

test('the inspector keeps only valid backend records, so a null one does not break its counts', () => {
  const controller = createVisualInspectorController({ frameEl: {} as HTMLIFrameElement });
  controller.setBackendFindings({
    findings: [
      { id: 'f1', category: 'lint', severity: 'warning', rule_id: 'r', title: 't', message: 'm' },
      null as never,
    ],
  });
  assert.equal(controller.getState().totalCount, 1);
  assert.equal(controller.getState().warningCount, 1);
});

test('scripts/preview-ui.ts copies the static assets when run as a script', () => {
  const out = tempDir('sandburg-preview-ui-');
  execFileSync(process.execPath, [join(ROOT, 'scripts/preview-ui.ts'), '--out', out], { encoding: 'utf8' });
  for (const file of ['code-explorer/styles.css', 'preview-ui/index.html', 'preview-ui/app.mjs', 'preview-ui/standalone.js']) {
    assert.ok(existsSync(join(out, file)), file);
  }
  assert.equal(typeof buildPreviewUi, 'function');
});

