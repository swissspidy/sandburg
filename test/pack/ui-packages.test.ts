/**
 * The UI packages (@swissspidy/sandburg-inspector, @swissspidy/sandburg-code-explorer,
 * @swissspidy/sandburg-preview-ui): each packed (which builds its dist/) and installed into an empty
 * project with the sandburg package packed from this commit, as the preview shell needs the browser
 * runtime of the sandburg it depends on. Their modules load and their types check from there.
 * Installing needs network access to the npm registry. npm run test:pack runs one file at a time:
 * this file and install.test.ts both pack sandburg, whose prepack removes and rebuilds dist/.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../..', import.meta.url));
const PACKAGES = ['sandburg-inspector', 'sandburg-code-explorer', 'sandburg-preview-ui'] as const;
let dir: string;
/** Package name → the files its tarball holds. */
const files = new Map<string, string[]>();

async function pack(cwd: string): Promise<{ name: string; filename: string; files: { path: string }[] }> {
  const { stdout } = await run('npm', ['pack', '--json', '--pack-destination', dir], { cwd, maxBuffer: 64 << 20 });
  return (JSON.parse(stdout.slice(stdout.indexOf('['))) as { name: string; filename: string; files: { path: string }[] }[])[0];
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'sandburg-ui-pack-'));
  const tarballs: string[] = [];
  for (const cwd of [root, ...PACKAGES.map((p) => join(root, 'packages', p))]) {
    const packed = await pack(cwd);
    files.set(packed.name, packed.files.map((f) => f.path));
    tarballs.push(join(dir, packed.filename));
  }
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  await run('npm', ['install', '--no-audit', '--no-fund', ...tarballs], { cwd: dir, maxBuffer: 64 << 20 });
});
after(() => rm(dir, { recursive: true, force: true }));

test('each UI package holds its build, its README and its license, and nothing else', () => {
  const common = ['LICENSE', 'README.md', 'package.json'];
  assert.deepEqual(files.get('@swissspidy/sandburg-inspector')?.sort(), [...common, 'dist/index.d.ts', 'dist/index.js'].sort());
  assert.deepEqual(files.get('@swissspidy/sandburg-code-explorer')?.sort(), [...common, 'dist/index.d.ts', 'dist/index.js', 'dist/styles.css'].sort());
  assert.deepEqual(
    files.get('@swissspidy/sandburg-preview-ui')?.sort(),
    [
      ...common,
      'dist/app.mjs',
      'dist/code-explorer.css',
      'dist/index.d.ts',
      'dist/index.html',
      'dist/index.js',
      'dist/standalone.html',
      'dist/standalone.js',
      'dist/styles.css',
    ].sort(),
  );
});

test('the installed packages load, and a host finds the shell and the runtime it serves', async () => {
  const { stdout } = await run(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const i = await import('@swissspidy/sandburg-inspector');
const e = await import('@swissspidy/sandburg-code-explorer');
const p = await import('@swissspidy/sandburg-preview-ui');
console.log(JSON.stringify({
  inspector: typeof i.createVisualInspectorController,
  explorer: typeof e.createCodeExplorer,
  runtimeBase: p.resolvePreviewConfig().runtimeBase,
  css: import.meta.resolve('@swissspidy/sandburg-code-explorer/styles.css'),
  shell: import.meta.resolve('@swissspidy/sandburg-preview-ui/index.html'),
  sw: import.meta.resolve('sandburg/browser-runtime/sw.js'),
}));`,
    ],
    { cwd: dir },
  );
  const out = JSON.parse(stdout) as Record<string, string>;
  assert.equal(out.inspector, 'function');
  assert.equal(out.explorer, 'function');
  assert.equal(out.runtimeBase, '/_sandburg_preview/browser-runtime');
  for (const key of ['css', 'shell', 'sw']) assert.ok(existsSync(new URL(out[key])), `${key}: ${out[key]}`);
  // The shell is one bundle: a host serves the directory as it is, with no import map.
  const app = await readFile(new URL('app.mjs', out.shell), 'utf8');
  assert.doesNotMatch(app, /^\s*import\b/m);
});

test("the UI packages' types check from the install", async () => {
  await writeFile(
    join(dir, 'use.ts'),
    `import { createVisualInspectorController, type VisualInspectorState } from '@swissspidy/sandburg-inspector';
import { createCodeExplorer, type CodeExplorerCounts } from '@swissspidy/sandburg-code-explorer';
import { resolvePreviewConfig, type PartialPreviewConfig, type PreviewConfig } from '@swissspidy/sandburg-preview-ui';
const partial: PartialPreviewConfig = { brand: 'Acme', apiBase: '/_acme/api', runtimeBase: '/_acme/runtime' };
export const config: PreviewConfig = resolvePreviewConfig(partial);
export function mount(frameEl: HTMLIFrameElement, containerEl: HTMLElement): void {
  let state: VisualInspectorState | null = null;
  let counts: CodeExplorerCounts | null = null;
  const explorer = createCodeExplorer({ containerEl, onCountsChange: (c) => (counts = c) });
  createVisualInspectorController({ frameEl, onStateChange: (s) => (state = s), onOpenFile: (path, line) => explorer.openFile(path, line) }).mount();
  void state;
  void counts;
}
`,
  );
  await writeFile(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { module: 'nodenext', moduleResolution: 'nodenext', target: 'es2022', lib: ['es2022', 'dom'], strict: true, noEmit: true, types: [] }, files: ['use.ts'] }),
  );
  await run(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', dir], { cwd: dir });
});
