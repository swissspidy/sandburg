import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createVisualInspectorController,
  DEFAULT_INSPECTOR_CATEGORIES,
  DEFAULT_INSPECTOR_HOST_ID,
  DEFAULT_INSPECTOR_LABEL,
  normalizeInspectorCategories,
} from '../../src/inspector/index.ts';
import {
  createCodeExplorer,
  DEFAULT_CODE_EXPLORER_CATEGORIES,
} from '../../src/code-explorer/index.ts';
import {
  DEFAULT_PREVIEW_CONFIG,
  resolvePreviewConfig,
} from '../../src/preview-ui/index.ts';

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
