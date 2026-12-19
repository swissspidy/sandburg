/**
 * Builds the UI packages in packages/ (ADR 0078) into their dist/:
 *
 * - @swissspidy/sandburg-inspector: index.js and index.d.ts (tsc).
 * - @swissspidy/sandburg-code-explorer: the same, and styles.css.
 * - @swissspidy/sandburg-preview-ui: index.js and index.d.ts (its configuration, for a host's
 *   TypeScript); app.mjs, the shell, bundled with the inspector and the code explorer (esbuild), so
 *   that a page loads it without an import map; the explorer's stylesheet as code-explorer.css; and
 *   the shell's own index.html, styles.css, standalone.html and standalone.js.
 *
 * Each package's build and prepack scripts run it with the package's name.
 *
 *   node scripts/ui-packages.ts <package> [--out <dir>]   # e.g. sandburg-preview-ui
 */
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as esbuild from 'esbuild';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

/** The UI packages, by their directory under packages/ (their name without @swissspidy/). */
export const UI_PACKAGES = ['sandburg-inspector', 'sandburg-code-explorer', 'sandburg-preview-ui'] as const;
export type UiPackage = (typeof UI_PACKAGES)[number];

const dirOf = (name: UiPackage) => join(ROOT, 'packages', name);

/** The shell's files, copied as they are. */
const SHELL_FILES = ['index.html', 'styles.css', 'standalone.html', 'standalone.js'];

/**
 * Bundles the shell (src/app.mjs) with the inspector and the code explorer from their sources: the
 * build needs neither package built first.
 */
export async function bundleShell(): Promise<string> {
  const result = await esbuild.build({
    entryPoints: [join(dirOf('sandburg-preview-ui'), 'src/app.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    write: false,
    alias: {
      '@swissspidy/sandburg-inspector': join(dirOf('sandburg-inspector'), 'src/index.ts'),
      '@swissspidy/sandburg-code-explorer': join(dirOf('sandburg-code-explorer'), 'src/index.ts'),
    },
    banner: { js: '// @swissspidy/sandburg-preview-ui: the preview shell, bundled with @swissspidy/sandburg-inspector and @swissspidy/sandburg-code-explorer.' },
  });
  return result.outputFiles[0].text;
}

/** Builds `name` into `out` (default: its dist/), which is emptied first. */
export async function buildUiPackage(name: UiPackage, out = join(dirOf(name), 'dist')): Promise<void> {
  const dir = dirOf(name);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-p', join(dir, 'tsconfig.build.json'), '--outDir', out], { cwd: ROOT, stdio: 'inherit' });
  if (name === 'sandburg-code-explorer') {
    await cp(join(dir, 'src/styles.css'), join(out, 'styles.css'));
  }
  if (name === 'sandburg-preview-ui') {
    for (const file of SHELL_FILES) await cp(join(dir, 'src', file), join(out, file));
    await cp(join(dirOf('sandburg-code-explorer'), 'src/styles.css'), join(out, 'code-explorer.css'));
    await writeFile(join(out, 'app.mjs'), await bundleShell());
  }
}

// Not import.meta.main, which needs Node.js 24.2: the package supports every Node.js 24.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const { values, positionals } = parseArgs({ options: { out: { type: 'string' } }, allowPositionals: true });
  const name = positionals[0] as UiPackage;
  if (!UI_PACKAGES.includes(name)) {
    console.error(`usage: node scripts/ui-packages.ts <${UI_PACKAGES.join('|')}> [--out <dir>]`);
    process.exit(2);
  }
  const out = values.out ? resolve(values.out) : undefined;
  await buildUiPackage(name, out);
  console.log(`${name}: ${out ?? join(dirOf(name), 'dist')}`);
}
