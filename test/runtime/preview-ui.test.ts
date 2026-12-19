/**
 * @swissspidy/sandburg-inspector, @swissspidy/sandburg-code-explorer and the
 * @swissspidy/sandburg-preview-ui shell, in Chromium: the inspector mounted in a same-origin frame
 * and the explorer beside it, then the shell as its package builds it (dist/), with a stub runtime
 * and a stub preview backend, served as a host serves them.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';
import { chromium, type Browser, type Page } from 'playwright-core';
import { buildUiPackage } from '../../scripts/ui-packages.ts';
import { tempDir } from '../unit/temp-dir.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Where the tests serve the shell's dist/, and where its default config looks for the runtime. */
const SHELL = '/preview';
const DEFAULT_RUNTIME = '/_sandburg_preview/browser-runtime';
const GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
const img = (attrs = '') => `<img src="${GIF}" width="40" height="40" ${attrs}>`;

/** The browser runtime's API as the shell uses it: every phase succeeds, and ready() loads the app frame. */
const STUB_RUNTIME = `
export async function isolate() { return true; }
export function appPath() { return '/app'; }
export function guardAppFrame() {}
export function detectFramework() { return 'static'; }
export function pageInstall() { return {}; }
export async function withGitDependencies(files) { return files; }
export async function loadHost() {
  globalThis.__sandburgServiceWorker = { url: '/sw.js', scope: '/' };
  const frame = document.getElementById('app');
  const ok = (value) => ({ ok: true, value });
  return {
    mount: async () => ok(),
    install: async () => ok(),
    start: async () => ok({ url: '/' }),
    ready: (url) => new Promise((resolve) => {
      frame.addEventListener('load', () => resolve(ok()), { once: true });
      frame.src = url;
    }),
    dispose: async () => ok(),
  };
}`;

const APP_FILE = 'export function App() {\n  return <img className="logo" src="logo.png" />;\n}\n';
const LOGO_FINDING = {
  id: 'a',
  category: 'accessibility',
  severity: 'error',
  rule_id: 'image-alt',
  title: 'Image has no alt',
  message: 'Add alt text to the logo',
  file_path: '/workspace/src/App.tsx',
  line: 2,
  selectors: ['img.logo'],
};
const REMOVED_FINDING = {
  id: 'b',
  category: 'lint',
  severity: 'warning',
  rule_id: 'no-unused',
  title: 'Unused import',
  message: 'Remove it',
  file_path: 'src/removed.ts',
  line: 1,
};

let server: Server;
let browser: Browser;
let origin: string;
const files = new Map<string, { type: string; body: string }>();
/** Requests served, by path. */
const hits = new Map<string, number>();
/** Frame documents for the component tests, by name. */
const frames = new Map<string, string>();
/** While set, /api/target/files waits until the test calls releaseFiles(). */
let holdFiles = false;
const heldFiles: (() => void)[] = [];
function releaseFiles(): void {
  holdFiles = false;
  for (const release of heldFiles.splice(0)) release();
}

const TYPES: Record<string, string> = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };

before(async () => {
  const js = 'text/javascript';
  // The components, for the component page.
  const components = await esbuild.build({
    stdin: {
      contents:
        "export { createVisualInspectorController } from './packages/sandburg-inspector/src/index.ts';\n" +
        "export { createCodeExplorer } from './packages/sandburg-code-explorer/src/index.ts';",
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    format: 'iife',
    globalName: 'ui',
    write: false,
    target: 'es2022',
  });
  files.set('/components.js', { type: js, body: components.outputFiles[0].text });
  files.set('/code-explorer/styles.css', {
    type: 'text/css',
    body: await readFile(join(ROOT, 'packages/sandburg-code-explorer/src/styles.css'), 'utf8'),
  });
  // The shell's package as it is built and published, at /preview/ and, to test the refusal, under /app.
  const dist = tempDir('sandburg-preview-ui-dist-');
  await buildUiPackage('sandburg-preview-ui', dist);
  for (const name of await readdir(dist)) {
    const type = TYPES[name.slice(name.lastIndexOf('.'))];
    if (!type) continue;
    const body = await readFile(join(dist, name), 'utf8');
    files.set(`${SHELL}/${name}`, { type, body });
    files.set(`/app/preview/${name}`, { type, body });
  }
  // The runtime at the default runtimeBase and at a custom one.
  files.set(`${DEFAULT_RUNTIME}/index.js`, { type: js, body: STUB_RUNTIME });
  files.set('/rt/index.js', { type: js, body: STUB_RUNTIME });
  files.set('/sw.js', { type: js, body: "self.addEventListener('fetch', () => {});" });
  files.set('/api/targets', {
    type: 'application/json',
    body: JSON.stringify({ targets: [{ id: 't1', label: 'Target one', credentials: { username: ' admin', password: 'secret ' } }], initialTargetId: 't1', root: '/x' }),
  });
  files.set('/api/target/findings', { type: 'application/json', body: JSON.stringify({ findings: [LOGO_FINDING, null, REMOVED_FINDING] }) });
  files.set('/api/target/files', { type: 'application/json', body: JSON.stringify({ files: { 'src/App.tsx': APP_FILE } }) });

  server = createServer((req, res) => void serve(req, res));
  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    // The files can come after the findings, as a slow backend sends them.
    if (path === '/api/target/files' && holdFiles) await new Promise<void>((resolve) => heldFiles.push(resolve));
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const file = files.get(path);
    if (file) return void res.writeHead(200, { 'content-type': file.type }).end(file.body);
    if (path === '/component.html') {
      const name = new URL(req.url ?? '/', 'http://x').searchParams.get('frame') ?? '';
      return void res.writeHead(200, { 'content-type': 'text/html' }).end(
        `<!doctype html><link rel="stylesheet" href="/code-explorer/styles.css"><body style="margin:0">` +
          `<div id="explorer" style="display:flex;width:900px;height:400px"></div>` +
          `<iframe id="frame" style="width:800px;height:600px;border:0" src="/frame/${encodeURIComponent(name)}"></iframe>` +
          `<script src="/components.js"></script></body>`,
      );
    }
    if (path.startsWith('/frame/')) {
      const body = frames.get(decodeURIComponent(path.slice('/frame/'.length)));
      if (body !== undefined) return void res.writeHead(200, { 'content-type': 'text/html' }).end(body);
    }
    if (path === '/app' || path.startsWith('/app/')) {
      return void res.writeHead(200, { 'content-type': 'text/html' }).end(`<!doctype html><h1>App</h1>${img('class="logo" alt=""')}`);
    }
    res.writeHead(404).end();
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  // localhost: a secure context over plain HTTP, as service workers and the clipboard need.
  origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ executablePath: process.env.SANDBURG_CHROMIUM });
});

after(async () => {
  await browser?.close();
  server?.close();
});

interface TestWindow {
  ui: {
    createVisualInspectorController: typeof import('../../packages/sandburg-inspector/src/index.ts').createVisualInspectorController;
    createCodeExplorer: typeof import('../../packages/sandburg-code-explorer/src/index.ts').createCodeExplorer;
  };
  inspector: import('../../packages/sandburg-inspector/src/index.ts').VisualInspectorController;
  explorer: import('../../packages/sandburg-code-explorer/src/index.ts').CodeExplorerController;
  state: import('../../packages/sandburg-inspector/src/index.ts').VisualInspectorState | null;
  counts: import('../../packages/sandburg-code-explorer/src/index.ts').CodeExplorerCounts | null;
  opened: [string, number, boolean] | null;
}

/** The component page with `frameHtml` in its frame, the explorer and the inspector created (not mounted). */
async function components(name: string, frameHtml: string): Promise<Page> {
  frames.set(name, `<!doctype html><html><body style="margin:0">${frameHtml}</body></html>`);
  const page = await browser.newPage();
  await page.goto(`${origin}/component.html?frame=${encodeURIComponent(name)}`);
  await page.evaluate(() => {
    const w = window as unknown as TestWindow;
    w.state = null;
    w.counts = null;
    w.opened = null;
    w.explorer = w.ui.createCodeExplorer({
      containerEl: document.getElementById('explorer')!,
      onCountsChange: (counts) => {
        w.counts = counts;
      },
    });
    w.inspector = w.ui.createVisualInspectorController({
      frameEl: document.getElementById('frame') as HTMLIFrameElement,
      onStateChange: (state) => {
        w.state = state;
      },
      onOpenFile: (path, line) => {
        w.opened = [path, line, w.explorer.openFile(path, line)];
      },
    });
  });
  return page;
}

const state = (page: Page) => page.evaluate(() => (window as unknown as TestWindow).inspector.getState());

test("a finding's file:line pill in the mounted inspector opens its source in the explorer, also when the findings came before the files", async () => {
  const page = await components('workflow', `<h1>App</h1>${img('class="logo" alt=""')}`);
  try {
    await page.evaluate((finding) => {
      const w = window as unknown as TestWindow;
      // Findings first: the explorer matches /workspace/src/App.tsx to src/App.tsx once the files arrive.
      w.explorer.setFindings([finding as never]);
      w.explorer.setFiles({ 'src/App.tsx': 'export function App() {\n  return <img className="logo" />;\n}\n' });
      w.inspector.setBackendFindings({ findings: [finding as never] });
      w.inspector.mount();
    }, LOGO_FINDING);
    const frame = page.frameLocator('#frame');
    await frame.locator('.pin').click();
    await frame.locator('.popover .loc-pill.is-clickable').click();
    assert.deepEqual(await page.evaluate(() => (window as unknown as TestWindow).opened), ['/workspace/src/App.tsx', 2, true]);
    assert.equal(await page.locator('.ce-file-row.is-selected').getAttribute('title'), 'src/App.tsx');
    assert.equal(await page.locator('.ce-line[data-line="2"]').getAttribute('data-sev'), 'error');
    assert.equal(await page.locator('.ce-diag-msg').textContent(), 'Add alt text to the logo');
    assert.deepEqual(await page.evaluate(() => (window as unknown as TestWindow).counts), { flaggedFileCount: 1, sourceFindings: 1, highestSev: 'error' });
  } finally {
    await page.close();
  }
});

test('the explorer leaves an ambiguous path unresolved, shows a past-the-end line at file level, counts only loaded files, and drops a stale line jump', async () => {
  const page = await components('explorer', '');
  try {
    const result = await page.evaluate(async () => {
      const w = window as unknown as TestWindow;
      const finding = (file_path: string, line: number, message: string) => ({ category: 'lint', severity: 'error' as const, rule_id: 'r', title: 't', message, file_path, line });
      w.explorer.setFiles({ 'lib/index.ts': 'a', 'src/index.ts': 'b\nc' });
      const ambiguous = w.explorer.openFile('index.ts');
      const absolute = w.explorer.openFile('/workspace/src/index.ts');
      w.explorer.setFindings([finding('src/index.ts', 9, 'past the end'), finding('removed.ts', 1, 'not loaded'), finding('index.ts', 1, 'ambiguous')]);
      const selected = document.querySelector('.ce-file-row.is-selected')?.getAttribute('title');
      const fileLevel = document.querySelector('.ce-diag-group.is-file-level .ce-diag-msg')?.textContent;
      const flaggedLines = document.querySelectorAll('.ce-line[data-sev]').length;
      const navDisabled = Array.from(document.querySelectorAll<HTMLButtonElement>('.ce-nav-btn')).every((b) => b.disabled);
      const counts = w.counts;
      // A line jump for a.ts, then b.ts opened before the next frame: no line of b.ts flashes.
      w.explorer.setFiles({ 'a.ts': '1\n2\n3', 'b.ts': '1\n2\n3' });
      w.explorer.openFile('a.ts', 2);
      w.explorer.openFile('b.ts');
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const flashed = document.querySelectorAll('.ce-line.is-flash').length;
      return { ambiguous, absolute, selected, fileLevel, flaggedLines, navDisabled, counts, flashed };
    });
    assert.deepEqual(result, {
      ambiguous: false,
      absolute: true,
      selected: 'src/index.ts',
      fileLevel: 'past the end',
      flaggedLines: 0,
      navDisabled: true,
      // The past-the-end finding is src/index.ts's; the other two match no loaded file.
      counts: { flaggedFileCount: 1, sourceFindings: 1, highestSev: 'error' },
      flashed: 0,
    });
  } finally {
    await page.close();
  }
});

test('the explorer stacks its sidebar above the source in a narrow container', async () => {
  const page = await components('narrow-explorer', '');
  try {
    const layout = (width: number) =>
      page.evaluate((w) => {
        document.getElementById('explorer')!.style.width = `${w}px`;
        const viewer = document.querySelector('.ce-viewer')!.getBoundingClientRect();
        return { direction: getComputedStyle(document.querySelector('.ce-layout')!).flexDirection, viewerWidth: Math.round(viewer.width) };
      }, width);
    assert.equal((await layout(900)).direction, 'row');
    const narrow = await layout(216);
    assert.equal(narrow.direction, 'column');
    assert.equal(narrow.viewerWidth, 216);
  } finally {
    await page.close();
  }
});

test('live findings follow attribute changes: an image that gets an alt is no longer flagged', async () => {
  const page = await components('alt', img('id="i"'));
  try {
    await page.evaluate(() => (window as unknown as TestWindow).inspector.mount());
    assert.equal((await state(page)).totalCount, 1);
    await page.frameLocator('#frame').locator('#i').evaluate((el) => el.setAttribute('alt', 'logo'));
    await page.waitForFunction(() => (window as unknown as TestWindow).state?.totalCount === 0, null, { timeout: 5000 });
  } finally {
    await page.close();
  }
});

test("a finding mapped by an attribute selector follows that attribute: data-state changes and its pin goes", async () => {
  const page = await components('selector-attr', '<button id="menu" data-state="open" style="width:80px;height:30px">Menu</button>');
  try {
    await page.evaluate(() => {
      const w = window as unknown as TestWindow;
      w.inspector.mount();
      w.inspector.setBackendFindings({
        findings: [{ id: 's', category: 'lint', severity: 'warning', rule_id: 'r', title: 'Open menu', message: 'm', selectors: ['[data-state="open"]'] }],
      });
    });
    assert.equal((await state(page)).totalMappedCount, 1);
    // data-state is in no list of the inspector's own: only the finding's selector names it.
    await page.frameLocator('#frame').locator('#menu').evaluate((el) => el.setAttribute('data-state', 'closed'));
    await page.waitForFunction(() => (window as unknown as TestWindow).state?.totalMappedCount === 0, null, { timeout: 5000 });
  } finally {
    await page.close();
  }
});

test('past 64 selector attributes the inspector watches every attribute: a change to the 65th still moves its pin', async () => {
  // 65 findings, each mapped by an attribute of its own; the last one's element is the one that changes.
  const buttons = Array.from({ length: 65 }, (_, n) => `<button id="b${n}" data-attr-${n}="on" style="width:20px;height:20px">${n}</button>`).join('');
  const page = await components('selector-attr-many', buttons);
  try {
    await page.evaluate(() => {
      const w = window as unknown as TestWindow;
      w.inspector.mount();
      w.inspector.setBackendFindings({
        findings: Array.from({ length: 65 }, (_, n) => ({ id: `s${n}`, category: 'lint', severity: 'info' as const, rule_id: 'r', title: `t${n}`, message: 'm', selectors: [`[data-attr-${n}="on"]`] })),
      });
    });
    assert.equal((await state(page)).totalMappedCount, 65);
    await page.frameLocator('#frame').locator('#b64').evaluate((el) => el.setAttribute('data-attr-64', 'off'));
    await page.waitForFunction(() => (window as unknown as TestWindow).state?.totalMappedCount === 64, null, { timeout: 5000 });
  } finally {
    await page.close();
  }
});

test('an inline style that changes every frame does not hold back the live checks: a new image without alt is flagged', async () => {
  const page = await components('busy-style', '<div id="spinner" style="width:10px;height:10px"></div>');
  try {
    await page.evaluate(() => (window as unknown as TestWindow).inspector.mount());
    assert.equal((await state(page)).totalCount, 0);
    await page.frameLocator('#frame').locator('#spinner').evaluate((el, gif) => {
      // An animation driven from script: a style mutation every frame, for as long as the test runs.
      let n = 0;
      const tick = () => {
        (el as HTMLElement).style.transform = `rotate(${n++}deg)`;
        requestAnimationFrame(tick);
      };
      tick();
      const image = document.createElement('img');
      image.src = gif;
      image.width = 40;
      image.height = 40;
      document.body.append(image);
    }, GIF);
    // Within the debounce's longest wait (1.2 s), not when the animation stops.
    await page.waitForFunction(() => (window as unknown as TestWindow).state?.totalCount === 1, null, { timeout: 4000 });
  } finally {
    await page.close();
  }
});

test("the crosshair is set only while picking and the app's cursor comes back; an app element with the host's ID is kept and inspected", async () => {
  const page = await components('cursor', `<div id="sandburg-visual-inspector-root">${img()}</div>`);
  try {
    const frame = page.frames().find((f) => f.url().includes('/frame/'))!;
    const cursor = () => frame.evaluate(() => document.documentElement.style.cursor);
    await frame.evaluate(() => {
      // Not pointer: a div that inherits it would count as clickable.
      document.documentElement.style.cursor = 'help';
    });
    await page.evaluate(() => (window as unknown as TestWindow).inspector.mount());
    assert.equal(await cursor(), 'help');
    assert.deepEqual(
      await frame.evaluate(() => Array.from(document.querySelectorAll('[id^="sandburg-visual-inspector-root"]'), (el) => [el.id, el.querySelector('img') !== null])),
      [['sandburg-visual-inspector-root', true], ['sandburg-visual-inspector-root-2', false]],
    );
    // The app's element is not the overlay: its image is inspected.
    assert.equal((await state(page)).totalCount, 1);

    await page.evaluate(() => (window as unknown as TestWindow).inspector.setInspectMode(true));
    assert.equal(await cursor(), 'crosshair');
    await page.evaluate(() => (window as unknown as TestWindow).inspector.setInspectMode(false));
    assert.equal(await cursor(), 'help');

    // The app changes the cursor while picking: its value stays.
    await page.evaluate(() => (window as unknown as TestWindow).inspector.setInspectMode(true));
    await frame.evaluate(() => {
      document.documentElement.style.cursor = 'move';
    });
    await page.evaluate(() => (window as unknown as TestWindow).inspector.unmount());
    assert.equal(await cursor(), 'move');
    assert.equal(await frame.evaluate(() => document.querySelectorAll('[id^="sandburg-visual-inspector-root"]').length), 1);
  } finally {
    await page.close();
  }
});

test('pins: the rendered count is what is on screen, Inspect draws pins it turns back on, and unmount clears the mapping', async () => {
  const page = await components('pins', `${img('id="near"')}<div style="height:2000px"></div>${img('id="far"')}`);
  try {
    await page.evaluate(() => (window as unknown as TestWindow).inspector.mount());
    const pins = () => page.frameLocator('#frame').locator('.pin').count();
    let s = await state(page);
    assert.deepEqual([s.totalMappedCount, s.mappedCount, await pins()], [2, 1, 1]);

    await page.evaluate(() => (window as unknown as TestWindow).inspector.setEnabled(false));
    s = await state(page);
    assert.deepEqual([s.enabled, s.mappedCount, await pins()], [false, 0, 0]);

    await page.evaluate(() => (window as unknown as TestWindow).inspector.setInspectMode(true));
    s = await state(page);
    assert.deepEqual([s.enabled, s.mappedCount, await pins()], [true, 1, 1]);

    await page.evaluate(() => (window as unknown as TestWindow).inspector.unmount());
    s = await state(page);
    assert.deepEqual([s.totalMappedCount, s.mappedCount, s.unmappedCount], [0, 0, 0]);
    const emitted = await page.evaluate(() => (window as unknown as TestWindow).state);
    assert.deepEqual([emitted?.totalMappedCount, emitted?.mappedCount], [0, 0]);
  } finally {
    await page.close();
  }
});

test('the drawer lists every mapped finding, past the 40 pins the page shows', async () => {
  const boxes = Array.from({ length: 45 }, (_, i) => `<div id="d${i}" style="display:inline-block;width:12px;height:12px;margin:2px;background:#ccc"></div>`).join('');
  const page = await components('many', boxes);
  try {
    await page.evaluate(() => {
      const w = window as unknown as TestWindow;
      w.inspector.setBackendFindings({
        findings: Array.from({ length: 45 }, (_, i) => ({ id: `f${i}`, category: 'lint', severity: 'info' as const, rule_id: `r${i}`, title: `Finding ${i}`, message: `m${i}`, selectors: [`#d${i}`] })),
      });
      w.inspector.mount();
      w.inspector.setDrawerOpen(true);
    });
    const frame = page.frameLocator('#frame');
    await frame.locator('.drawer .link-btn', { hasText: 'Show all 45' }).click();
    assert.equal(await frame.locator('.drawer .finding-row-btn').count(), 45);
    assert.equal(await frame.locator('.pin').count(), 40);
    const s = await state(page);
    assert.deepEqual([s.totalCount, s.totalMappedCount, s.mappedCount, s.unmappedCount], [45, 45, 40, 0]);
  } finally {
    await page.close();
  }
});

test('a live rule stops after 12 findings, not after 12 elements checked', async () => {
  const fitting = '<div style="width:300px"><table style="width:100px"><tr><td>x</td></tr></table></div>'.repeat(13);
  const wide = '<div style="width:100px"><table style="width:400px"><tr><td>wide</td></tr></table></div>';
  const page = await components('tables', fitting + wide);
  try {
    await page.evaluate(() => (window as unknown as TestWindow).inspector.mount());
    assert.equal((await state(page)).totalCount, 1);
    assert.match((await page.frameLocator('#frame').locator('.pin').getAttribute('aria-label')) ?? '', /Wide table lacks horizontal scroll container/);
  } finally {
    await page.close();
  }
});

/** The shell, served from `dir` with `config`. */
async function shell(config: Record<string, unknown>, viewport = { width: 1280, height: 800 }, dir = SHELL) {
  const context = await browser.newContext({ viewport, permissions: ['clipboard-read', 'clipboard-write'] });
  await context.addInitScript((c) => {
    (window as unknown as { __SANDBURG_PREVIEW_CONFIG__: unknown }).__SANDBURG_PREVIEW_CONFIG__ = c;
  }, config);
  const page = await context.newPage();
  await page.goto(`${origin}${dir}/index.html`);
  return { context, page };
}

test('the shell: a blank runtimeBase loads the runtime from the default path, malformed findings are dropped for both views, and a finding opens its source only when the explorer has it', async () => {
  // runtimeBase ' ' is no override: the runtime comes from the default path (/rt has the same stub).
  holdFiles = true;
  const before = { custom: hits.get('/rt/index.js') ?? 0, fallback: hits.get(`${DEFAULT_RUNTIME}/index.js`) ?? 0 };
  const { context, page } = await shell({ apiBase: '/api', runtimeBase: ' ' });
  try {
    // The findings first (the inspector counts the two valid ones), then the files.
    await page.locator('#inspector-badge:not([hidden])', { hasText: /^2$/ }).waitFor();
    releaseFiles();
    await page.locator('#status-pill[data-state="running"]').waitFor({ timeout: 30_000 });
    assert.ok((hits.get(`${DEFAULT_RUNTIME}/index.js`) ?? 0) > before.fallback);
    assert.equal(hits.get('/rt/index.js') ?? 0, before.custom);
    // The console drawer is closed: its text is there, not visible.
    await page.waitForFunction(() => document.getElementById('console-log')?.textContent?.includes('skipped 1 malformed finding record(s)'));
    // Only the finding for a loaded file counts for the Code badge.
    await page.locator('#code-badge:not([hidden])', { hasText: /^1$/ }).waitFor();

    const app = page.frameLocator('#app');
    await app.locator('[data-dock-key="drawer"]').click();
    await app.locator('.drawer .loc-pill.is-clickable', { hasText: 'src/removed.ts:1' }).click();
    assert.equal(await page.locator('#workspace-split').getAttribute('data-view'), 'preview');
    assert.equal(await page.locator('#live-status').textContent(), 'Source unavailable: src/removed.ts');

    await app.locator('.drawer .finding-row-btn').click();
    await app.locator('.popover .loc-pill.is-clickable', { hasText: '/workspace/src/App.tsx:2' }).click();
    assert.equal(await page.locator('#workspace-split').getAttribute('data-view'), 'split');
    assert.equal(await page.locator('.ce-file-row.is-selected').getAttribute('title'), 'src/App.tsx');
    assert.equal(await page.locator('.ce-diag-msg').textContent(), 'Add alt text to the logo');

    // A credential is copied as it is, with its spaces.
    await page.locator('#credentials-btn').click();
    await page.locator('[data-copy-target="cred-username"]').click();
    await page.locator('[data-copy-target="cred-username"][data-copied]').waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), ' admin');

    // App output is bounded before the console keeps it.
    await page.evaluate(() => console.log(`[runtime:stdout] ${'y'.repeat(20_000)}`));
    const last = await page.evaluate(() => Array.from(document.querySelectorAll('#console-log .log-msg')).at(-1)?.textContent ?? '');
    assert.ok(last.length < 8100, `kept ${last.length} characters`);
    assert.match(last, /\[truncated\]$/);
  } finally {
    releaseFiles();
    await context.close();
  }
});

test("the shell keeps an app route under /app as the app's, and so does the stand-alone tab", async () => {
  const before = { custom: hits.get('/rt/index.js') ?? 0, fallback: hits.get(`${DEFAULT_RUNTIME}/index.js`) ?? 0 };
  const { context, page } = await shell({ apiBase: '/api', runtimeBase: '/rt/' });
  try {
    await page.locator('#status-pill[data-state="running"]').waitFor({ timeout: 30_000 });
    // The runtime came from runtimeBase, not from the default path.
    assert.ok((hits.get('/rt/index.js') ?? 0) > before.custom);
    assert.equal(hits.get(`${DEFAULT_RUNTIME}/index.js`) ?? 0, before.fallback);
    await page.locator('#route-input').fill('/app/settings');
    await page.locator('#route-input').press('Enter');
    assert.equal(await page.locator('#route-input').inputValue(), '/app/settings');
    assert.equal(await page.locator('#app').getAttribute('src'), '/app/app/settings');

    const [tab] = await Promise.all([page.waitForEvent('popup'), page.locator('#open-tab-btn').click()]);
    await tab.waitForLoadState();
    assert.equal(await tab.locator('#app').getAttribute('src'), '/app/app/settings');
    for (const [route, src] of [['/settings', '/app/settings'], ['/', '/app/'], ['/app/settings?x=1#h', '/app/app/settings?x=1#h']]) {
      await tab.goto(`${origin}${SHELL}/standalone.html?route=${encodeURIComponent(route)}`);
      assert.equal(await tab.locator('#app').getAttribute('src'), src, route);
    }
  } finally {
    await context.close();
  }
});

test('the shell refuses an API base under /app, whose requests the service worker would give to the app', async () => {
  const { context, page } = await shell({ apiBase: '/app/api' });
  try {
    await page.locator('#status-pill[data-state="error"]').waitFor();
    assert.equal(await page.locator('#boot-title').textContent(), 'Invalid preview configuration');
    assert.match((await page.locator('#boot-detail').textContent()) ?? '', /apiBase "\/app\/api" is under \/app/);
  } finally {
    await context.close();
  }
});

test('the shell refuses to run when it is itself served under /app, where the service worker would give its files to the app', async () => {
  const { context, page } = await shell({ apiBase: '/api' }, undefined, '/app/preview');
  try {
    await page.locator('#status-pill[data-state="error"]').waitFor();
    assert.equal(await page.locator('#boot-title').textContent(), 'Invalid preview configuration');
    assert.match((await page.locator('#boot-detail').textContent()) ?? '', /served from \/app\/preview\/, under \/app/);
  } finally {
    await context.close();
  }
});

test('a second shell tab on the same origin stops, since both would share one runtime, and runs once the first is closed', async () => {
  const { context, page } = await shell({ apiBase: '/api' });
  try {
    await page.locator('#status-pill[data-state="running"]').waitFor({ timeout: 30_000 });
    const second = await context.newPage();
    await second.goto(`${origin}${SHELL}/index.html`);
    await second.locator('#status-pill[data-state="error"]').waitFor();
    assert.equal(await second.locator('#boot-title').textContent(), 'The preview is open in another tab');
    // The stand-alone tab shows the first shell's app: it is no second shell.
    const [tab] = await Promise.all([page.waitForEvent('popup'), page.locator('#open-tab-btn').click()]);
    await tab.waitForLoadState();
    assert.equal(await tab.locator('#app').getAttribute('src'), '/app/');
    await page.close();
    await second.reload();
    await second.locator('#status-pill[data-state="running"]').waitFor({ timeout: 30_000 });
  } finally {
    await context.close();
  }
});

test('every toolbar control can be reached on a 320px screen', async () => {
  const { context, page } = await shell({ apiBase: '/api' }, { width: 320, height: 640 });
  try {
    await page.locator('#status-pill[data-state="running"]').waitFor({ timeout: 30_000 });
    const controls = page.locator('#preview-toolbar button:visible');
    assert.ok((await controls.count()) >= 6);
    for (const control of await controls.all()) {
      await control.scrollIntoViewIfNeeded();
      const box = await control.boundingBox();
      const name = (await control.getAttribute('aria-label')) ?? (await control.textContent());
      assert.ok(box && box.x >= 0 && box.x + box.width <= 320, `${name?.trim()} is outside the screen: ${JSON.stringify(box)}`);
    }
  } finally {
    await context.close();
  }
});
