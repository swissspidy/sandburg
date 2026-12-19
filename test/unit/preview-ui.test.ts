import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createVisualInspectorController,
  DEFAULT_INSPECTOR_CATEGORIES,
  DEFAULT_INSPECTOR_HOST_ID,
  DEFAULT_INSPECTOR_LABEL,
  normalizeInspectorCategories,
  normalizeInspectorFindings,
} from '../../packages/sandburg-inspector/src/index.ts';
import {
  createCodeExplorer,
  DEFAULT_CODE_EXPLORER_CATEGORIES,
} from '../../packages/sandburg-code-explorer/src/index.ts';
import {
  DEFAULT_PREVIEW_CATEGORIES,
  DEFAULT_PREVIEW_CONFIG,
  isUnderAppPath,
  normalizeBasePath,
  normalizePreviewCategories,
  previewPassPrefixes,
  resolvePreviewConfig,
} from '../../packages/sandburg-preview-ui/src/index.ts';
import { UI_PACKAGES } from '../../scripts/ui-packages.ts';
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
  assert.equal(defaults.runtimeBase, '/_sandburg_preview/browser-runtime');
  assert.equal(defaults.inspector.hostId, DEFAULT_INSPECTOR_HOST_ID);
  assert.equal(defaults.inspector.label, DEFAULT_INSPECTOR_LABEL);
  assert.deepEqual(defaults.features, { findings: true, gitProxy: true });

  const custom = resolvePreviewConfig({
    brand: 'Acme',
    title: 'Acme Preview',
    apiBase: '/_acme/api///',
    runtimeBase: '/_acme/sandburg/browser-runtime/',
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
  assert.equal(custom.runtimeBase, '/_acme/sandburg/browser-runtime');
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

test('the preview-ui defaults are the inspector\'s and the code explorer\'s, which it does not import', () => {
  assert.deepEqual(DEFAULT_PREVIEW_CATEGORIES, DEFAULT_INSPECTOR_CATEGORIES);
  assert.deepEqual(DEFAULT_PREVIEW_CONFIG.inspector.categories, DEFAULT_INSPECTOR_CATEGORIES);
  assert.equal(DEFAULT_PREVIEW_CONFIG.inspector.hostId, DEFAULT_INSPECTOR_HOST_ID);
  assert.equal(DEFAULT_PREVIEW_CONFIG.inspector.label, DEFAULT_INSPECTOR_LABEL);
  // The same normalization as the inspector's, so the config and the inspector agree.
  const input = [
    { id: 'all', label: 'Ignored' },
    { id: ' lint ', label: ' Lint ' },
    { id: 'lint', label: 'Duplicate' },
    { id: 'custom', label: '  ' },
  ];
  assert.deepEqual(normalizePreviewCategories(input), normalizeInspectorCategories(input));
  assert.deepEqual(normalizePreviewCategories([]), normalizeInspectorCategories([]));
});

test('preview-ui static files reference the shell\'s own files by relative path, with no hardcoded app branding', () => {
  const src = join(ROOT, 'packages/sandburg-preview-ui/src');
  const indexHtml = readFileSync(join(src, 'index.html'), 'utf8');
  assert.match(indexHtml, /href="\.\/code-explorer\.css"/);
  assert.match(indexHtml, /href="\.\/styles\.css"/);
  assert.match(indexHtml, /src="\.\/app\.mjs"/);

  const appMjs = readFileSync(join(src, 'app.mjs'), 'utf8');
  assert.match(appMjs, /from '@swissspidy\/sandburg-inspector'/);
  assert.match(appMjs, /from '@swissspidy\/sandburg-code-explorer'/);
  assert.match(appMjs, /from '\.\/index\.ts'/);
  assert.match(appMjs, /__SANDBURG_PREVIEW_CONFIG__/);
});

test('resolvePreviewConfig keeps omitted or blank bases on the defaults, and a root base at the root', () => {
  for (const blank of [undefined, '', '   ']) {
    const config = resolvePreviewConfig({ apiBase: blank, runtimeBase: blank });
    assert.equal(config.apiBase, DEFAULT_PREVIEW_CONFIG.apiBase, JSON.stringify(blank));
    assert.equal(config.runtimeBase, DEFAULT_PREVIEW_CONFIG.runtimeBase, JSON.stringify(blank));
  }
  assert.equal(normalizeBasePath(' '), null);
  assert.equal(normalizeBasePath(42), null);
  assert.equal(normalizeBasePath('/'), '');
  assert.equal(normalizeBasePath('//'), '');
  assert.equal(normalizeBasePath('/x/'), '/x');
  // As the browser requests it: dot segments resolved, also percent-encoded ones; a leading // is a path, not a host.
  assert.equal(normalizeBasePath('/a/./b/'), '/a/b');
  assert.equal(normalizeBasePath('//evil.example/x'), '/evil.example/x');
  assert.equal(normalizeBasePath('api'), '/api');
  // Resolved to a leading //, a path stays a path: //api in a request URL would be the host "api".
  assert.equal(normalizeBasePath('/a/..//api'), '/api');
  assert.equal(normalizeBasePath('/a/%2e%2e//api/'), '/api');
  assert.equal(resolvePreviewConfig({ apiBase: '/a/..//api', runtimeBase: '/a/%2e%2e//rt' }).apiBase, '/api');
  assert.equal(resolvePreviewConfig({ runtimeBase: '/a/%2e%2e//rt' }).runtimeBase, '/rt');
  assert.equal(new URL(`${resolvePreviewConfig({ apiBase: '/a/..//api' }).apiBase}/targets`, 'https://shell.example').host, 'shell.example');

  const root = resolvePreviewConfig({ apiBase: '/', runtimeBase: ' / ' });
  assert.equal(root.apiBase, '');
  assert.equal(root.runtimeBase, '');
  // The shell joins `${apiBase}/targets`: at the root that is /targets, not //targets.
  assert.equal(`${root.apiBase}/targets`, '/targets');
});

test('resolvePreviewConfig refuses an API or runtime base under /app, which the service worker gives to the app', () => {
  for (const apiBase of ['/app', '/app/', '/app/api']) {
    assert.throws(() => resolvePreviewConfig({ apiBase }), /apiBase "\/app(\/api)?" is under \/app/);
  }
  assert.throws(() => resolvePreviewConfig({ runtimeBase: '/app/runtime' }), /runtimeBase "\/app\/runtime" is under \/app/);
  assert.equal(isUnderAppPath('/app/preview/'), true);
  assert.equal(isUnderAppPath('/apps/'), false);
  // Dot segments that lead under /app, also percent-encoded: the browser would request /app/api/targets.
  for (const apiBase of ['/other/../app/api', '/other/%2e%2e/app/api', '/other/%2E%2E/app', '/./app/api']) {
    assert.throws(() => resolvePreviewConfig({ apiBase }), /is under \/app/, apiBase);
  }
  assert.throws(() => resolvePreviewConfig({ runtimeBase: '/x/../app/runtime' }), /runtimeBase "\/app\/runtime" is under \/app/);
  // The /app check sees the final base: //app/api, from /a/..//app/api, is /app/api.
  assert.throws(() => resolvePreviewConfig({ apiBase: '/a/..//app/api' }), /apiBase "\/app\/api" is under \/app/);
  assert.throws(() => resolvePreviewConfig({ runtimeBase: '/a/%2e%2e//app' }), /runtimeBase "\/app" is under \/app/);
  assert.equal(resolvePreviewConfig({ apiBase: '/app/../api' }).apiBase, '/api');
  // Paths that only start with the same letters are not under /app.
  assert.equal(resolvePreviewConfig({ apiBase: '/apps/api' }).apiBase, '/apps/api');
  assert.equal(resolvePreviewConfig({ apiBase: '/application' }).apiBase, '/application');
});

test('previewPassPrefixes leaves the API and the shell\'s own files to the host, and never all of / at the root', () => {
  assert.deepEqual(previewPassPrefixes(resolvePreviewConfig({ apiBase: '/_acme/api' }), '/_acme/preview/'), [
    '/_acme/api/',
    '/_acme/preview/',
  ]);
  assert.deepEqual(previewPassPrefixes(resolvePreviewConfig({ apiBase: '/_acme/api' }), '/_acme/preview'), [
    '/_acme/api/',
    '/_acme/preview/',
  ]);
  const root = previewPassPrefixes(resolvePreviewConfig({ apiBase: '/' }), '/');
  assert.ok(!root.includes('/'), 'a root base must not pass every path: the app has absolute URLs of its own');
  assert.deepEqual(root, [
    '/targets',
    '/target/',
    '/git',
    '/index.html',
    '/app.mjs',
    '/styles.css',
    '/code-explorer.css',
    '/standalone.html',
    '/standalone.js',
  ]);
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

const EXPECTED_DIST: Record<string, string[]> = {
  'sandburg-inspector': ['index.d.ts', 'index.js'],
  'sandburg-code-explorer': ['index.d.ts', 'index.js', 'styles.css'],
  'sandburg-preview-ui': [
    'app.mjs',
    'code-explorer.css',
    'index.d.ts',
    'index.html',
    'index.js',
    'standalone.html',
    'standalone.js',
    'styles.css',
  ],
};

test('scripts/ui-packages.ts builds each UI package when run as a script, the shell bundled with no bare imports', () => {
  assert.deepEqual([...UI_PACKAGES].sort(), Object.keys(EXPECTED_DIST).sort());
  for (const name of UI_PACKAGES) {
    const out = tempDir(`${name}-`);
    execFileSync(process.execPath, [join(ROOT, 'scripts/ui-packages.ts'), name, '--out', out], { encoding: 'utf8' });
    assert.deepEqual(readdirSync(out).sort(), EXPECTED_DIST[name], name);
    if (name === 'sandburg-preview-ui') {
      const app = readFileSync(join(out, 'app.mjs'), 'utf8');
      assert.doesNotMatch(app, /^\s*import\b/m, 'the shell bundle must not import anything the host would have to serve');
      assert.match(app, /createVisualInspectorController/);
      assert.match(app, /createCodeExplorer/);
      assert.equal(
        readFileSync(join(out, 'code-explorer.css'), 'utf8'),
        readFileSync(join(ROOT, 'packages/sandburg-code-explorer/src/styles.css'), 'utf8'),
      );
      // The types a host needs import nothing from the other packages.
      assert.doesNotMatch(readFileSync(join(out, 'index.d.ts'), 'utf8'), /from '/);
    }
  }
});

test("the packages' stylesheets are side effects to a bundler, their JavaScript is not", () => {
  for (const name of ['sandburg-code-explorer', 'sandburg-preview-ui']) {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'packages', name, 'package.json'), 'utf8')) as { sideEffects: unknown };
    // A bare import of styles.css must survive tree shaking (webpack drops it under sideEffects: false).
    assert.deepEqual(pkg.sideEffects, ['**/*.css'], name);
  }
});

test('scripts/ui-packages.ts refuses an unknown package', () => {
  assert.throws(
    () => execFileSync(process.execPath, [join(ROOT, 'scripts/ui-packages.ts'), 'sandburg'], { encoding: 'utf8', stdio: 'pipe' }),
    /sandburg-inspector/,
  );
  assert.ok(existsSync(join(ROOT, 'packages/sandburg-preview-ui/package.json')));
});
